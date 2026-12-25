import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import type { Units } from '../data/settings';
import { areaText, dateText } from './format';

/**
 * The two charts on the statistics panel, drawn as plain SVG.
 *
 * House rules followed here: one series, one colour (the territory colour stepped down for charts,
 * `--chart`); 2px lines and a faint wash under them; bars at most 24px wide with rounded tops;
 * solid hairline grid; a label only where it earns its place (the latest value, the best month);
 * every value also reachable by hover, by a tap, by keyboard and in a table.
 */

const M2_PER_KM2 = 1_000_000;
const M2_PER_HA = 10_000;
const M2_PER_MI2 = 2_589_988.110336;
const M2_PER_ACRE = 4046.8564224;

/** One unit for a whole axis, chosen from the largest value on it. */
function areaAxis(maxM2: number, units: Units): { unit: string; per: number } {
  if (units === 'imperial')
    return maxM2 >= 0.5 * M2_PER_MI2
      ? { unit: 'mi²', per: M2_PER_MI2 }
      : { unit: 'acres', per: M2_PER_ACRE };
  if (maxM2 >= 0.5 * M2_PER_KM2) return { unit: 'km²', per: M2_PER_KM2 };
  if (maxM2 >= 2 * M2_PER_HA) return { unit: 'ha', per: M2_PER_HA };
  return { unit: 'm²', per: 1 };
}

/** Round, evenly spaced axis values from 0 to just past `max`. */
function ticks(max: number, count = 3): number[] {
  if (!(max > 0)) return [0, 1];
  const raw = max / count;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = 0; v < max + step * 0.999; v += step) out.push(Number(v.toPrecision(10)));
  return out;
}

function tickText(v: number): string {
  return v.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function useWidth(): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(
      ([entry]) => entry && setWidth(Math.floor(entry.contentRect.width)),
    );
    observer.observe(el);
    setWidth(Math.floor(el.getBoundingClientRect().width));
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

/**
 * Which point of a chart is being read. A mouse passing over shows values as it goes. A tap, a
 * click or the arrow keys pick a point, and that one stays up until another is picked or the user
 * turns to something else: on a touch screen there is no hovering, so a tap has to do the showing.
 */
function useReading(count: number) {
  const [index, setIndex] = useState<number | null>(null);
  const [picked, setPicked] = useState(false);
  const frame = useRef<HTMLElement>(null);
  // A pick is dropped by a press anywhere outside the chart. (Not when the chart loses focus: on
  // an iPhone, pressing a button that belongs to the chart takes focus away from it first.)
  useEffect(() => {
    if (!picked) return;
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Node && frame.current?.contains(e.target)) return;
      setPicked(false);
      setIndex(null);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [picked]);
  const active = index !== null && index < count ? index : null;
  return {
    frame,
    /** The point whose value is on show, if any. */
    active,
    /** True when it was chosen on purpose rather than passed over. */
    picked: picked && active !== null,
    hover: (i: number | null) => {
      if (!picked) setIndex(i);
    },
    pick: (i: number) => {
      setIndex(i);
      setPicked(true);
    },
    clear: () => {
      setPicked(false);
      setIndex(null);
    },
  };
}

/** The bubble is at most this wide (the stylesheet's limit) and about this tall, in pixels. */
const TIP_MAX_WIDTH = 220;
const TIP_HEIGHT = 72;

function Tooltip({
  x,
  y,
  width,
  children,
}: {
  /** Where the point the bubble is about is drawn in the plot. */
  x: number;
  y: number;
  width: number;
  children: ReactNode;
}) {
  // Keep the bubble inside the chart. It goes beside the pointer, on the side with more room.
  // Where even that side is narrower than the bubble (a phone: the chart is hardly wider than
  // the bubble can get), the gap between the two gives way and the bubble stops at the chart's
  // edge. The gap is a box of its own that shrinks, so nothing has to be measured.
  const right = x > width / 2;
  const room = right ? x - 10 : width - x - 10;
  // It sits at the top of the plot, unless it could end up on the very point it is about: with
  // no room beside the pointer for a bubble at its widest, and the point high up, it goes below
  // the point instead.
  const top = room < TIP_MAX_WIDTH && y < TIP_HEIGHT + 8 ? y + 12 : 0;
  const gap = <span className="chart-tip-gap" style={{ flexBasis: width - room }} />;
  return (
    // Hidden from screen readers: the same words are announced from a line of their own.
    <div className={`chart-tip-row${right ? ' leftward' : ''}`} style={{ top }} aria-hidden="true">
      {!right && gap}
      <div className="chart-tip">{children}</div>
      {right && gap}
    </div>
  );
}

function ChartFrame({
  frame,
  title,
  subtitle,
  reading,
  table,
  onLeave,
  children,
}: {
  frame: React.RefObject<HTMLElement | null>;
  title: string;
  subtitle: string;
  /** The picked value in words, announced to screen readers as it changes. */
  reading: string;
  /** Built only when asked for: a long history makes thousands of rows. */
  table: () => ReactNode;
  /** The keyboard has left the chart for something else. */
  onLeave: () => void;
  children: ReactNode;
}) {
  const [tableOpen, setTableOpen] = useState(false);
  return (
    <figure
      className="chart"
      ref={frame}
      onBlur={(e) => {
        const to = e.relatedTarget;
        if (to instanceof Node && !e.currentTarget.contains(to)) onLeave();
      }}
    >
      <figcaption>
        <span className="chart-title">{title}</span>
        <span className="chart-sub">{subtitle}</span>
      </figcaption>
      {children}
      <p className="sr-only" aria-live="polite">
        {reading}
      </p>
      <details className="more chart-table" onToggle={(e) => setTableOpen(e.currentTarget.open)}>
        <summary>Show as a table</summary>
        {tableOpen && table()}
      </details>
    </figure>
  );
}

// ---------------------------------------------------------------------------------------------
// Territory over time
// ---------------------------------------------------------------------------------------------

export interface GrowthPoint {
  id: string;
  /** Epoch ms of the run. */
  t: number;
  name: string;
  gainedM2: number;
  totalM2: number;
}

const H = 170;
const AXIS_BAND = 22;
const PAD_TOP = 14;
const PAD_LEFT = 4;

function timeTicks(from: number, to: number, maxCount: number): { t: number; label: string }[] {
  const span = to - from;
  const year = 365.25 * 86_400_000;
  const out: { t: number; label: string }[] = [];
  if (span > 2.5 * year) {
    const every = Math.max(1, Math.ceil(span / year / maxCount));
    const first = new Date(from).getFullYear() + 1;
    for (let y = first; new Date(y, 0, 1).getTime() < to; y += every) {
      out.push({ t: new Date(y, 0, 1).getTime(), label: String(y) });
    }
    return out;
  }
  const months = Math.max(1, Math.round(span / (year / 12)));
  const every = Math.max(1, Math.ceil(months / maxCount));
  const start = new Date(from);
  const cursor = new Date(start.getFullYear(), start.getMonth() + 1, 1);
  while (cursor.getTime() < to) {
    if ((cursor.getFullYear() * 12 + cursor.getMonth()) % every === 0) {
      out.push({
        t: cursor.getTime(),
        label: cursor.toLocaleDateString(
          undefined,
          cursor.getMonth() === 0 || span > year
            ? { month: 'short', year: '2-digit' }
            : { month: 'short' },
        ),
      });
    }
    cursor.setMonth(cursor.getMonth() + 1);
  }
  return out;
}

export function GrowthChart({
  points,
  units,
  now,
  onPick,
}: {
  points: GrowthPoint[];
  units: Units;
  now: number;
  onPick: (id: string) => void;
}) {
  const [ref, width] = useWidth();
  const { frame, active, picked, hover, pick, clear } = useReading(points.length);
  const clip = useId();

  const last = points[points.length - 1]!;
  const axis = areaAxis(last.totalM2, units);
  const yTicks = ticks(last.totalM2 / axis.per);
  const yMax = yTicks[yTicks.length - 1]!;
  const labelWidth = Math.max(...yTicks.map((v) => tickText(v).length)) * 7 + 10;
  const plotW = Math.max(40, width - PAD_LEFT - labelWidth);
  const t0 = points[0]!.t;
  const span = Math.max(now, last.t) - t0;
  // A lone run still needs some width to sit in.
  const from = span < 14 * 86_400_000 ? t0 - 14 * 86_400_000 : t0 - span * 0.02;
  const to = Math.max(now, last.t);
  const x = (t: number) => PAD_LEFT + ((t - from) / (to - from)) * plotW;
  const y = (m2: number) => PAD_TOP + (1 - m2 / axis.per / yMax) * (H - PAD_TOP);

  // Territory changes in jumps, one per run: a stepped line says that honestly.
  const line = useMemo(() => {
    let d = `M${x(from).toFixed(1)},${y(0).toFixed(1)}`;
    let level = 0;
    for (const p of points) {
      d += `L${x(p.t).toFixed(1)},${y(level).toFixed(1)}L${x(p.t).toFixed(1)},${y(p.totalM2).toFixed(1)}`;
      level = p.totalM2;
    }
    return `${d}L${x(to).toFixed(1)},${y(level).toFixed(1)}`;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [points, width, units, now]);
  const area = `${line}L${x(to).toFixed(1)},${y(0).toFixed(1)}Z`;

  const nearest = (clientX: number, rect: DOMRect): number => {
    const t = from + ((clientX - rect.left - PAD_LEFT) / plotW) * (to - from);
    let best = 0;
    for (let i = 1; i < points.length; i++) {
      if (Math.abs(points[i]!.t - t) < Math.abs(points[best]!.t - t)) best = i;
    }
    return best;
  };
  const onKey = (e: KeyboardEvent) => {
    const at = active ?? points.length - 1;
    if (e.key === 'ArrowLeft') pick(Math.max(0, at - 1));
    else if (e.key === 'ArrowRight') pick(Math.min(points.length - 1, at + 1));
    else if (e.key === 'Home') pick(0);
    else if (e.key === 'End') pick(points.length - 1);
    else if (e.key === 'Enter' || e.key === ' ') onPick(points[at]!.id);
    else if (e.key === 'Escape' && picked) {
      // Lets go of the picked point only; the next Escape closes the panel as usual.
      clear();
      e.stopPropagation();
    } else return;
    e.preventDefault();
  };

  const shown = active === null ? null : points[active]!;
  const xTicks = timeTicks(from, to, Math.max(2, Math.floor(plotW / 78)));

  return (
    <ChartFrame
      frame={frame}
      title="Territory over time"
      subtitle={`${axis.unit}, after each run`}
      reading={
        picked && shown
          ? `${shown.name}, ${dateText(shown.t)}: ${areaText(shown.gainedM2, units)} of new ground, ${areaText(shown.totalM2, units)} in all.`
          : ''
      }
      onLeave={clear}
      table={() => (
        <table>
          <thead>
            <tr>
              <th>Run</th>
              <th>Date</th>
              <th>New ground</th>
              <th>Territory</th>
            </tr>
          </thead>
          <tbody>
            {points
              .slice()
              .reverse()
              .map((p) => (
                <tr key={p.id}>
                  <td>{p.name}</td>
                  <td>{dateText(p.t)}</td>
                  <td>{areaText(p.gainedM2, units)}</td>
                  <td>{areaText(p.totalM2, units)}</td>
                </tr>
              ))}
          </tbody>
        </table>
      )}
    >
      <div className="chart-plot" ref={ref}>
        {width > 0 && (
          <svg
            width={width}
            height={H + AXIS_BAND}
            role="img"
            aria-label={`Territory over time. Now ${areaText(last.totalM2, units)} after ${points.length} runs with loops. Use the arrow keys to step through runs, Enter to open one.`}
            tabIndex={0}
            onKeyDown={onKey}
            onPointerMove={(e) => {
              // A finger dragging across is scrolling the panel, not reading the chart.
              if (e.pointerType === 'mouse')
                hover(nearest(e.clientX, e.currentTarget.getBoundingClientRect()));
            }}
            onPointerLeave={() => hover(null)}
            onClick={(e) => pick(nearest(e.clientX, e.currentTarget.getBoundingClientRect()))}
          >
            <defs>
              <clipPath id={clip}>
                <rect x={PAD_LEFT} y={0} width={plotW} height={H} />
              </clipPath>
            </defs>
            {yTicks.map((v) => (
              <g key={v}>
                <line
                  className="grid"
                  x1={PAD_LEFT}
                  x2={PAD_LEFT + plotW}
                  y1={y(v * axis.per)}
                  y2={y(v * axis.per)}
                />
                <text className="tick" x={PAD_LEFT + plotW + 8} y={y(v * axis.per) + 4}>
                  {tickText(v)}
                </text>
              </g>
            ))}
            {xTicks.map((tick) => (
              <text key={tick.t} className="tick" x={x(tick.t)} y={H + 16} textAnchor="middle">
                {tick.label}
              </text>
            ))}
            <g clipPath={`url(#${clip})`}>
              <path className="area" d={area} />
              <path className="line" d={line} />
            </g>
            {shown && (
              <line className="crosshair" x1={x(shown.t)} x2={x(shown.t)} y1={PAD_TOP - 6} y2={H} />
            )}
            <circle
              className="dot"
              cx={shown ? x(shown.t) : x(to)}
              cy={y(shown ? shown.totalM2 : last.totalM2)}
              r={5}
            />
          </svg>
        )}
        {shown && width > 0 && (
          <Tooltip x={x(shown.t)} y={y(shown.totalM2)} width={width}>
            <strong>{areaText(shown.totalM2, units)}</strong>
            <span>
              +{areaText(shown.gainedM2, units)} · {shown.name}
            </span>
            <span>{dateText(shown.t)}</span>
          </Tooltip>
        )}
      </div>
      {/* Reading a value and opening the run are two steps: a tap that threw you out of the
          statistics and into a run's card was a tap too far. */}
      <div className="chart-pick">
        {picked && shown ? (
          <>
            <span className="chart-pick-name">{shown.name}</span>
            <button className="btn small" onClick={() => onPick(shown.id)}>
              Open this run
            </button>
          </>
        ) : (
          <span className="chart-pick-hint">Pick a point on the chart to see its run.</span>
        )}
      </div>
    </ChartFrame>
  );
}

// ---------------------------------------------------------------------------------------------
// New ground per month
// ---------------------------------------------------------------------------------------------

export interface MonthBar {
  /** First day of the month, epoch ms. */
  t: number;
  gainedM2: number;
  runs: number;
}

export function MonthlyChart({ months, units }: { months: MonthBar[]; units: Units }) {
  const [ref, width] = useWidth();
  const { frame, active, picked, hover, pick, clear } = useReading(months.length);

  const max = Math.max(...months.map((m) => m.gainedM2));
  const axis = areaAxis(max, units);
  const yTicks = ticks(max / axis.per);
  const yMax = yTicks[yTicks.length - 1]!;
  const labelWidth = Math.max(...yTicks.map((v) => tickText(v).length)) * 7 + 10;
  const plotW = Math.max(40, width - PAD_LEFT - labelWidth);
  const slot = plotW / months.length;
  const barW = Math.max(3, Math.min(24, slot - 2));
  const y = (m2: number) => PAD_TOP + (1 - m2 / axis.per / yMax) * (H - PAD_TOP);
  const best = months.reduce((b, m, i) => (m.gainedM2 > months[b]!.gainedM2 ? i : b), 0);
  const monthName = (t: number, long = false) =>
    new Date(t).toLocaleDateString(
      undefined,
      long ? { month: 'long', year: 'numeric' } : { month: 'short' },
    );
  const everyOther = slot < 30;

  const bar = (m: MonthBar, i: number) => {
    const left = PAD_LEFT + i * slot + (slot - barW) / 2;
    const top = y(m.gainedM2);
    const h = y(0) - top;
    if (h < 0.5) return null;
    const r = Math.min(4, barW / 2, h);
    // Rounded at the data end, square on the baseline.
    const d = `M${left},${y(0)}V${top + r}Q${left},${top} ${left + r},${top}H${left + barW - r}Q${left + barW},${top} ${left + barW},${top + r}V${y(0)}Z`;
    return <path key={m.t} className={`bar${active === i ? ' active' : ''}`} d={d} />;
  };

  const shown = active === null ? null : months[active]!;
  const onKey = (e: KeyboardEvent) => {
    const at = active ?? months.length - 1;
    if (e.key === 'ArrowLeft') pick(Math.max(0, at - 1));
    else if (e.key === 'ArrowRight') pick(Math.min(months.length - 1, at + 1));
    else if (e.key === 'Escape' && picked) {
      clear();
      e.stopPropagation();
    } else return;
    e.preventDefault();
  };
  const runsText = (n: number) => `${n.toLocaleString()} run${n === 1 ? '' : 's'} with loops`;
  const indexAt = (clientX: number, rect: DOMRect) =>
    Math.max(0, Math.min(months.length - 1, Math.floor((clientX - rect.left - PAD_LEFT) / slot)));

  return (
    <ChartFrame
      frame={frame}
      title="New ground by month"
      subtitle={`${axis.unit}, last ${months.length} months`}
      reading={
        picked && shown
          ? `${monthName(shown.t, true)}: ${areaText(shown.gainedM2, units)} of new ground, ${runsText(shown.runs)}.`
          : ''
      }
      onLeave={clear}
      table={() => (
        <table>
          <thead>
            <tr>
              <th>Month</th>
              <th>New ground</th>
              <th>Runs with loops</th>
            </tr>
          </thead>
          <tbody>
            {months
              .slice()
              .reverse()
              .map((m) => (
                <tr key={m.t}>
                  <td>{monthName(m.t, true)}</td>
                  <td>{areaText(m.gainedM2, units)}</td>
                  <td>{m.runs}</td>
                </tr>
              ))}
          </tbody>
        </table>
      )}
    >
      <div className="chart-plot" ref={ref}>
        {width > 0 && (
          <svg
            width={width}
            height={H + AXIS_BAND}
            role="img"
            aria-label={`New ground by month. Best month: ${monthName(months[best]!.t, true)} with ${areaText(months[best]!.gainedM2, units)}. Use the arrow keys to step through months.`}
            tabIndex={0}
            onKeyDown={onKey}
            onPointerMove={(e) => {
              if (e.pointerType === 'mouse')
                hover(indexAt(e.clientX, e.currentTarget.getBoundingClientRect()));
            }}
            onPointerLeave={() => hover(null)}
            onClick={(e) => pick(indexAt(e.clientX, e.currentTarget.getBoundingClientRect()))}
          >
            {yTicks.map((v) => (
              <g key={v}>
                <line
                  className="grid"
                  x1={PAD_LEFT}
                  x2={PAD_LEFT + plotW}
                  y1={y(v * axis.per)}
                  y2={y(v * axis.per)}
                />
                <text className="tick" x={PAD_LEFT + plotW + 8} y={y(v * axis.per) + 4}>
                  {tickText(v)}
                </text>
              </g>
            ))}
            {months.map(bar)}
            {months.map((m, i) =>
              everyOther && (months.length - 1 - i) % 2 === 1 ? null : (
                <text
                  key={m.t}
                  className="tick"
                  x={PAD_LEFT + i * slot + slot / 2}
                  y={H + 16}
                  textAnchor="middle"
                >
                  {monthName(m.t)}
                </text>
              ),
            )}
          </svg>
        )}
        {shown && width > 0 && (
          <Tooltip x={PAD_LEFT + active! * slot + slot / 2} y={y(shown.gainedM2)} width={width}>
            <strong>{areaText(shown.gainedM2, units)}</strong>
            <span>{monthName(shown.t, true)}</span>
            <span>{runsText(shown.runs)}</span>
          </Tooltip>
        )}
      </div>
    </ChartFrame>
  );
}
