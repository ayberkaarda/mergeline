import { useLayoutEffect, useRef, useState } from 'react';
import type { CurvePoint } from './results';
import { count, ms } from './results';

export interface ChartSeries {
  readonly label: string;
  /** `ours` is drawn in the accent, `base` (the baseline) in a neutral ink. */
  readonly kind: 'ours' | 'base';
  readonly points: readonly CurvePoint[];
}

const HEIGHT = 280;
const PAD = { top: 28, right: 16, bottom: 40, left: 52 };
const LABEL_GAP = 16;

/** A round step that splits `max` into about `parts` intervals. */
export function niceStep(max: number, parts = 4): number {
  if (max <= 0) return 1;
  const raw = max / parts;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const scaled = raw / magnitude;
  const nice = scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 2.5 ? 2.5 : scaled <= 5 ? 5 : 10;
  return nice * magnitude;
}

/** `65k`, `1.2M`, `800` for axis ticks. */
function opsTick(value: number): string {
  if (value >= 1e6) return `${+(value / 1e6).toFixed(1)}M`;
  if (value >= 1e3) return `${+(value / 1e3).toFixed(1)}k`;
  return String(value);
}

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => setWidth(Math.max(240, Math.floor(element.clientWidth)));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/**
 * Cumulative time against operations applied, one line per engine, with the final value written
 * at the end of each line. The same numbers are listed in a table under the chart.
 */
export function CumulativeChart({
  series,
  caption,
}: {
  readonly series: readonly ChartSeries[];
  /** Names what the chart shows, for the table and assistive technology. */
  readonly caption: string;
}) {
  const [ref, width] = useWidth();
  const maxOps = Math.max(1, ...series.flatMap((each) => each.points.map(([ops]) => ops)));
  const maxMs = Math.max(0, ...series.flatMap((each) => each.points.map(([, time]) => time)));
  const yStep = niceStep(maxMs);
  const yMax = Math.max(yStep, Math.ceil(maxMs / yStep) * yStep);
  const xStep = niceStep(maxOps);
  const plotW = width - PAD.left - PAD.right;
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const x = (ops: number) => PAD.left + (ops / maxOps) * plotW;
  const y = (time: number) => PAD.top + plotH - (time / yMax) * plotH;
  const yTicks = Array.from({ length: Math.round(yMax / yStep) + 1 }, (_, i) => i * yStep);
  const xTicks: number[] = [];
  for (let at = 0; at <= maxOps + 1e-9; at += xStep) xTicks.push(at);

  // End labels sit above the last point, right-aligned; the lower one moves down if they touch.
  const ends = series
    .map((each) => {
      const last = each.points.at(-1) ?? [0, 0];
      return { each, last, labelY: y(last[1]) - 8 };
    })
    .sort((a, b) => a.labelY - b.labelY);
  for (let i = 1; i < ends.length; i++) {
    const above = ends[i - 1];
    const current = ends[i];
    if (above && current && current.labelY - above.labelY < LABEL_GAP) {
      current.labelY = above.labelY + LABEL_GAP;
    }
  }

  const summary = series
    .map((each) => `${each.label} ${ms(each.points.at(-1)?.[1] ?? 0)} ms`)
    .join(', ');

  return (
    <figure className="bench-chart">
      <div className="bench-chart__plot" ref={ref}>
        <svg
          width={width}
          height={HEIGHT}
          viewBox={`0 0 ${width} ${HEIGHT}`}
          role="img"
          aria-label={`${caption}. After ${count(maxOps)} operations: ${summary}.`}
        >
          <g className="bench-chart__grid">
            {yTicks.map((tick) => (
              <g key={tick}>
                <line x1={PAD.left} x2={width - PAD.right} y1={y(tick)} y2={y(tick)} />
                <text x={PAD.left - 10} y={y(tick)} dy="0.32em" textAnchor="end">
                  {count(tick)}
                </text>
              </g>
            ))}
            {xTicks.map((tick, index) => (
              <text
                key={tick}
                x={x(tick)}
                y={PAD.top + plotH + 18}
                textAnchor={index === 0 ? 'start' : index === xTicks.length - 1 ? 'end' : 'middle'}
              >
                {opsTick(tick)}
              </text>
            ))}
          </g>
          <text className="bench-chart__axis" x={PAD.left - 10} y={PAD.top - 14} textAnchor="end">
            ms
          </text>
          <text className="bench-chart__axis" x={width - PAD.right} y={HEIGHT - 4} textAnchor="end">
            operations applied
          </text>
          {series.map((each) => (
            <polyline
              key={each.label}
              className={`bench-chart__line bench-chart__line--${each.kind}`}
              points={[[0, 0] as const, ...each.points]
                .map(([ops, time]) => `${x(ops).toFixed(1)},${y(time).toFixed(1)}`)
                .join(' ')}
            />
          ))}
          {ends.map(({ each, last, labelY }) => (
            <text
              key={each.label}
              className={`bench-chart__end bench-chart__end--${each.kind}`}
              x={Math.min(x(last[0]), width - PAD.right)}
              y={labelY}
              textAnchor="end"
            >
              {each.label} {ms(last[1])} ms
            </text>
          ))}
        </svg>
      </div>
      <details className="bench-data">
        <summary>Chart data as a table</summary>
        <div className="sc-scrollx">
          <table className="sc-table">
            <caption className="ml-visually-hidden">{caption}</caption>
            <thead>
              <tr>
                <th scope="col">Operations applied</th>
                {series.map((each) => (
                  <th key={each.label} scope="col">
                    {each.label}, ms
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(series[0]?.points ?? []).map(([ops], index) => (
                <tr key={ops}>
                  <td>{count(ops)}</td>
                  {series.map((each) => (
                    <td key={each.label} className="bench-num">
                      {ms(each.points[index]?.[1] ?? 0)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
