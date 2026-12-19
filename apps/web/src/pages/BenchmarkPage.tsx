import publishedJson from '@mergeline/crdt-wasm/results.json';
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { CumulativeChart } from '../benchmark/CumulativeChart';
import type { BenchResponse, LiveRun } from '../benchmark/protocol';
import {
  comparison,
  compact,
  count,
  type EngineResult,
  kib,
  median,
  MIN_TIMER_STEPS,
  mib,
  ms,
  opsPerSecond,
  parseEngine,
  parseResults,
  type PublishedResults,
} from '../benchmark/results';
import { crdtIncluded } from '../lab/crdt/wasm';
import { Button, cx, Icon, Segmented } from '../ui';

/** Size of the run in this browser: a few seconds on a laptop. */
const LIVE_OPS = 20_000;
const LIVE_RUNS = 5;

const ENGINE_NAMES = { mergeline: 'Mergeline (WASM)', yjs: 'Yjs' } as const;

const published: PublishedResults = parseResults(publishedJson);

/**
 * The benchmark: the published run of the Node harness, and a smaller run in this browser on
 * demand. The two are shown apart and never mixed.
 */
export function BenchmarkPage() {
  const traces = published.traces;
  const [traceName, setTraceName] = useState(
    () => traces.find((trace) => trace.name === 'automerge-paper')?.name ?? traces[0]?.name ?? '',
  );
  const trace = traces.find((each) => each.name === traceName) ?? traces[0];
  const live = useLiveRun();
  const liveRef = useRef<HTMLElement>(null);

  const start = () => {
    live.start();
    liveRef.current?.scrollIntoView({ block: 'nearest' });
  };

  return (
    <div className="sc-pagewrap bench">
      <main className="sc-pageinner bench__inner" aria-labelledby="bench-title">
        <div className="sc-pagehead bench__head">
          <div className="bench__intro">
            <div className="bench__title">
              <h1 id="bench-title">Benchmark</h1>
              <span className="sc-tag">Published run · {published.date}</span>
            </div>
            <p>
              Mergeline’s own sequence CRDT, compiled from Rust to WebAssembly, against Yjs. Both
              replay the same editing trace as text edits, and every edit produces the update a
              synced editor would send.
            </p>
          </div>
          <div className="bench__actions">
            <Segmented
              label="Trace"
              mode="radio"
              options={traces.map((each) => ({
                value: each.name,
                label: `${each.name} · ${count(each.ops)} ops`,
              }))}
              value={traceName}
              onChange={setTraceName}
            />
            <Button
              variant="primary"
              icon="play"
              onClick={start}
              disabled={!crdtIncluded || live.state.kind === 'running'}
            >
              {live.state.kind === 'running' ? 'Running…' : 'Run in this browser'}
            </Button>
          </div>
        </div>

        {trace && (
          <>
            <p className="bench__machine">
              <Icon name="database" size="sm" />
              <span>
                Measured with <code>pnpm --filter @mergeline/crdt-wasm bench:publish</code> on{' '}
                {published.machine.cpu} ({published.machine.threads} threads,{' '}
                {published.machine.memoryGiB} GiB), {published.machine.os}; Node{' '}
                {published.machine.node}, {published.machine.rustc.replace(/ \(.*\)$/, '')}, Yjs{' '}
                {published.machine.yjs}. Each engine and trace ran in its own process; medians of{' '}
                {trace.mergeline.localMs.length} runs.
              </span>
            </p>
            <div className="sc-grid3">
              <ThroughputCard
                title="Replay throughput"
                ops={trace.ops}
                mergeline={trace.mergeline.localMs}
                yjs={trace.yjs.localMs}
                note={`median of ${trace.mergeline.localMs.length} runs, every edit encoded`}
              />
              <MemoryCard mergeline={trace.mergeline} yjs={trace.yjs} />
              <SizeCard mergeline={trace.mergeline} yjs={trace.yjs} />
            </div>
            <div className="sc-grid-chart">
              <ChartCard
                title="Cumulative replay time"
                subtitle={`ms against operations applied, median run of ${trace.name}`}
                mergeline={trace.mergeline}
                yjs={trace.yjs}
              />
              <RunsCard
                mergeline={trace.mergeline}
                yjs={trace.yjs}
                footer={
                  <>
                    Published run on {published.date}. Raw results:{' '}
                    <code>packages/crdt-wasm/bench/results.json</code>.
                  </>
                }
              />
            </div>
            <AllMeasurements ops={trace.ops} mergeline={trace.mergeline} yjs={trace.yjs} />
          </>
        )}

        <LiveSection state={live.state} sectionRef={liveRef} />
      </main>
    </div>
  );
}

/* Cards ---------------------------------------------------------------------------------- */

function Bars({
  mergeline,
  yjs,
  format,
}: {
  readonly mergeline: number;
  readonly yjs: number;
  readonly format: (value: number) => string;
}) {
  const max = Math.max(mergeline, yjs, 1e-9);
  const row = (name: string, value: number, kind: 'ours' | 'base') => (
    <div className="sc-bar">
      <span>
        <span className={cx('sc-swatch', kind === 'ours' ? 'sc-ours' : 'sc-base')} />
        {name}
      </span>
      <span className="sc-bar__track" aria-hidden="true">
        <span
          className={cx('sc-bar__fill', kind === 'ours' ? 'sc-ours' : 'sc-base')}
          style={{ width: `${(value / max) * 100}%`, display: 'block' }}
        />
      </span>
      <span className="sc-bar__v">{format(value)}</span>
    </div>
  );
  return (
    <div className="bench-bars">
      {row(ENGINE_NAMES.mergeline, mergeline, 'ours')}
      {row(ENGINE_NAMES.yjs, yjs, 'base')}
    </div>
  );
}

interface MetricCardProps {
  readonly title: string;
  readonly better: 'higher' | 'lower';
  readonly unit: string;
  readonly format: (value: number) => string;
  /** Undefined when the value could not be measured; the card then says so instead. */
  readonly mergeline: number | undefined;
  readonly yjs: number | undefined;
  readonly words: { readonly more: string; readonly less: string };
  readonly note: string;
}

function MetricCard({ title, better, unit, format, mergeline, yjs, words, note }: MetricCardProps) {
  const id = useId();
  const measured = mergeline !== undefined && yjs !== undefined;
  return (
    <section className="sc-card bench-metric" aria-labelledby={id}>
      <div className="bench-metric__head">
        <h2 className="sc-card__label" id={id}>
          {title}
        </h2>
        <span className="bench-metric__better">{better} is better</span>
      </div>
      <div className="sc-metric__val">
        <span className="sc-metric__num">{mergeline === undefined ? '–' : format(mergeline)}</span>
        <span className="sc-metric__unit">{unit} · Mergeline</span>
      </div>
      {measured ? (
        <>
          <Bars mergeline={mergeline} yjs={yjs} format={format} />
          <p className="sc-verdict">
            {comparison(mergeline, yjs, better, words)} <span>{note}</span>
          </p>
        </>
      ) : (
        <p className="sc-verdict">
          Too short to time{' '}
          <span>
            the median run took fewer than {MIN_TIMER_STEPS} steps of this browser’s clock, so no
            rate is shown
          </span>
        </p>
      )}
    </section>
  );
}

/**
 * Memory after one replay. The engines are measured in different ways (WebAssembly linear memory
 * only grows, so its figure is a high-water mark; Yjs lives on the garbage-collected JavaScript
 * heap), so the card names each method and draws no ratio or verdict between them.
 */
function MemoryCard({
  mergeline,
  yjs,
}: {
  readonly mergeline: EngineResult;
  readonly yjs: EngineResult;
}) {
  const id = useId();
  const row = (name: string, kind: 'ours' | 'base', value: string, method: string) => (
    <div className="bench-memory__row">
      <dt>
        <span className={cx('sc-swatch', kind === 'ours' ? 'sc-ours' : 'sc-base')} />
        {name}
      </dt>
      <dd className="bench-memory__value">{value}</dd>
      <dd className="bench-memory__method">{method}</dd>
    </div>
  );
  return (
    <section className="sc-card bench-metric" aria-labelledby={id}>
      <div className="bench-metric__head">
        <h2 className="sc-card__label" id={id}>
          Memory after replay
        </h2>
      </div>
      <dl className="bench-memory">
        {row(
          ENGINE_NAMES.mergeline,
          'ours',
          mergeline.memory ? `${mib(mergeline.memory.wasmBytes)} MiB` : '–',
          mergeline.memory
            ? `WASM linear memory growth, a high-water mark; plus ${mib(mergeline.memory.heapBytes)} MiB JS heap`
            : 'not measured',
        )}
        {row(
          ENGINE_NAMES.yjs,
          'base',
          yjs.memory ? `${mib(yjs.memory.heapBytes)} MiB` : '–',
          yjs.memory ? 'JS heap growth after a forced garbage collection' : 'not measured',
        )}
      </dl>
      <p className="sc-verdict">
        Measured differently <span>no ratio between them; see the benchmark notes</span>
      </p>
    </section>
  );
}

function ThroughputCard({
  title,
  ops,
  mergeline,
  yjs,
  resolutionMs = 0,
  note,
}: {
  readonly title: string;
  readonly ops: number;
  readonly mergeline: readonly number[];
  readonly yjs: readonly number[];
  /** Smallest step of the clock that timed the runs. */
  readonly resolutionMs?: number;
  readonly note: string;
}) {
  return (
    <MetricCard
      title={title}
      better="higher"
      unit="ops/s"
      format={compact}
      mergeline={opsPerSecond(ops, mergeline, resolutionMs)}
      yjs={opsPerSecond(ops, yjs, resolutionMs)}
      words={{ more: 'faster', less: 'slower' }}
      note={note}
    />
  );
}

function SizeCard({
  mergeline,
  yjs,
}: {
  readonly mergeline: EngineResult;
  readonly yjs: EngineResult;
}) {
  return (
    <MetricCard
      title="Encoded size"
      better="lower"
      unit="KiB"
      format={kib}
      mergeline={mergeline.stateBytes}
      yjs={yjs.stateBytes}
      words={{ more: 'larger', less: 'smaller' }}
      note="whole document as one update"
    />
  );
}

function ChartCard({
  title,
  subtitle,
  mergeline,
  yjs,
}: {
  readonly title: string;
  readonly subtitle: string;
  readonly mergeline: EngineResult;
  readonly yjs: EngineResult;
}) {
  const id = useId();
  return (
    <section className="sc-card bench-chartcard" aria-labelledby={id}>
      <div className="bench-chartcard__head">
        <h2 className="sc-card__label" id={id}>
          {title}
        </h2>
        <span className="bench-chartcard__sub">{subtitle}</span>
      </div>
      <CumulativeChart
        caption={`${title}, ${subtitle}`}
        series={[
          { label: 'Yjs', kind: 'base', points: yjs.curve },
          { label: 'Mergeline', kind: 'ours', points: mergeline.curve },
        ]}
      />
    </section>
  );
}

function RunsCard({
  mergeline,
  yjs,
  footer,
}: {
  readonly mergeline: EngineResult;
  readonly yjs: EngineResult;
  readonly footer: ReactNode;
}) {
  const id = useId();
  const medianOf = (result: EngineResult) => median(result.localMs);
  return (
    <section className="sc-card bench-runs" aria-labelledby={id}>
      <h2 className="sc-card__label" id={id}>
        Runs · total replay time
      </h2>
      <table className="sc-table bench-runs__table">
        <thead>
          <tr>
            <th scope="col">Run</th>
            <th scope="col">
              <span className="sc-swatch sc-ours" />
              Mergeline
            </th>
            <th scope="col">
              <span className="sc-swatch sc-base" />
              Yjs
            </th>
          </tr>
        </thead>
        <tbody>
          {mergeline.localMs.map((time, index) => {
            const other = yjs.localMs[index];
            return (
              <tr key={index}>
                <td>{index + 1}</td>
                <td
                  className={cx('bench-num', time === medianOf(mergeline) && 'bench-num--median')}
                >
                  {ms(time)} ms
                </td>
                <td className={cx('bench-num', other === medianOf(yjs) && 'bench-num--median')}>
                  {other === undefined ? '–' : `${ms(other)} ms`}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="bench-runs__foot">
        <Icon name="timeline" size="sm" />
        <span>Underlined: the median run, drawn in the chart. {footer}</span>
      </p>
    </section>
  );
}

function AllMeasurements({
  ops,
  mergeline,
  yjs,
}: {
  readonly ops: number;
  readonly mergeline: EngineResult;
  readonly yjs: EngineResult;
}) {
  const id = useId();
  const rate = (times: readonly number[]) => {
    const value = opsPerSecond(ops, times);
    return value === undefined ? 'too short to time' : count(Math.round(value));
  };
  const rows: [string, (result: EngineResult) => string][] = [
    ['Local edits, ops/s (median)', (result) => rate(result.localMs)],
    ['Remote updates applied, ops/s (median)', (result) => rate(result.remoteMs)],
    ['Load whole state, ms (median)', (result) => ms(median(result.loadMs))],
    ['Encoded state, KiB', (result) => kib(result.stateBytes)],
    ['Sum of per-edit updates, KiB', (result) => kib(result.updateBytes)],
    [
      'Memory growth after replay, MiB (measured differently per engine)',
      (result) =>
        result.memory
          ? result.memory.wasmBytes > 0
            ? `${mib(result.memory.wasmBytes)} WASM linear (high-water) + ${mib(result.memory.heapBytes)} JS heap`
            : `${mib(result.memory.heapBytes)} JS heap (after GC)`
          : '–',
    ],
  ];
  return (
    <section className="sc-card sc-scrollx bench-all" aria-labelledby={id}>
      <h2 className="sc-card__label" id={id}>
        All measurements · {count(ops)} operations
      </h2>
      <table className="sc-table">
        <thead>
          <tr>
            <th scope="col">Measure</th>
            <th scope="col">{ENGINE_NAMES.mergeline}</th>
            <th scope="col">{ENGINE_NAMES.yjs}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, value]) => (
            <tr key={label}>
              <td>{label}</td>
              <td className="bench-num">{value(mergeline)}</td>
              <td className="bench-num">{value(yjs)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/* Run in this browser ---------------------------------------------------------------------- */

type LiveState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'running';
      readonly engine: 'mergeline' | 'yjs' | undefined;
      readonly run: number;
      readonly runs: number;
      readonly done: number;
      readonly total: number;
    }
  | { readonly kind: 'done'; readonly result: LiveRun }
  | { readonly kind: 'error'; readonly message: string };

/** Starts the benchmark worker on demand and follows its messages. */
function useLiveRun() {
  const [state, setState] = useState<LiveState>({ kind: 'idle' });
  const worker = useRef<Worker | undefined>(undefined);

  useEffect(() => () => worker.current?.terminate(), []);

  const start = useCallback(() => {
    worker.current?.terminate();
    const next = new Worker(new URL('../benchmark/bench.worker.ts', import.meta.url), {
      type: 'module',
      name: 'benchmark',
    });
    worker.current = next;
    setState({
      kind: 'running',
      engine: undefined,
      run: 0,
      runs: LIVE_RUNS,
      done: 0,
      total: 2 * LIVE_RUNS,
    });
    const finish = (final: LiveState) => {
      setState(final);
      next.terminate();
      if (worker.current === next) worker.current = undefined;
    };
    next.onmessage = (event: MessageEvent<BenchResponse>) => {
      const message = event.data;
      if (message.type === 'progress') {
        const { engine, run, runs, done, total } = message;
        setState({ kind: 'running', engine, run, runs, done, total });
      } else if (message.type === 'done') {
        try {
          // The page reads the worker's numbers with the same checks as the published ones.
          const { result } = message;
          parseEngine(result.mergeline, 'mergeline');
          parseEngine(result.yjs, 'yjs');
          const resolution = result.timerResolutionMs;
          if (!Number.isFinite(resolution) || resolution < 0) {
            throw new Error('Benchmark results: timerResolutionMs should be a non-negative number');
          }
          finish({ kind: 'done', result });
        } catch (error) {
          finish({ kind: 'error', message: String(error) });
        }
      } else {
        finish({ kind: 'error', message: message.message });
      }
    };
    next.onerror = (event) => finish({ kind: 'error', message: event.message || 'Worker failed' });
    next.postMessage({ type: 'run', ops: LIVE_OPS, runs: LIVE_RUNS });
  }, []);

  return { state, start };
}

/** A short name for this browser, from its user agent. */
function browserName(): string {
  const agent = navigator.userAgent;
  const match =
    /(Edg|Firefox|Chrome|Version)\/(\d+)/.exec(agent) ?? /(Safari)\/(\d+)/.exec(agent) ?? undefined;
  const names: Record<string, string> = {
    Edg: 'Edge',
    Firefox: 'Firefox',
    Chrome: 'Chrome',
    Version: 'Safari',
    Safari: 'Safari',
  };
  const platform = /Android|iPhone|iPad|Mac OS X|Windows|Linux/.exec(agent)?.[0] ?? 'this device';
  return match ? `${names[match[1] ?? ''] ?? match[1]} ${match[2]} on ${platform}` : 'this browser';
}

function LiveSection({
  state,
  sectionRef,
}: {
  readonly state: LiveState;
  readonly sectionRef: React.RefObject<HTMLElement | null>;
}) {
  const done = state.kind === 'done' ? state.result : undefined;
  const finished = useMemo(
    () => (done ? new Date(done.finishedAt).toLocaleTimeString([], { timeStyle: 'short' }) : ''),
    [done],
  );
  const engineLabel = (engine: 'mergeline' | 'yjs' | undefined) =>
    engine ? ENGINE_NAMES[engine] : 'Loading';
  const progress = state.kind === 'running' ? state.done / state.total : 0;
  return (
    <section
      className="bench-live"
      aria-labelledby="bench-live-title"
      ref={sectionRef}
      data-live-state={state.kind}
    >
      <div className="bench-live__head">
        <h2 id="bench-live-title">This browser</h2>
        {done && (
          <span className="sc-tag">
            Your run · {browserName()} · {finished}
          </span>
        )}
      </div>
      <p className="bench-live__intro">
        A smaller synthetic trace ({count(LIVE_OPS)} edits, {LIVE_RUNS} runs per engine after one
        warm-up run, the engines taking turns in alternating order) replayed in a Web Worker against
        both engines, here and now. These numbers belong to this browser and are kept apart from the
        published run. Memory is not measured here: browsers do not report a comparable heap figure.
      </p>
      {state.kind === 'idle' &&
        (crdtIncluded ? (
          <p className="sc-card bench-live__empty">
            Not run yet. <b>Run in this browser</b> at the top of the page starts it; it takes a few
            seconds and nothing leaves this device.
          </p>
        ) : (
          <p className="bench-live__note" role="note">
            This build of the app was made without the Rust toolchain, so it does not include the
            Mergeline CRDT and cannot run the benchmark.
          </p>
        ))}
      {state.kind === 'running' && (
        <div className="sc-card bench-live__progress">
          <label htmlFor="bench-progress">
            {engineLabel(state.engine)}
            {state.engine && `, run ${state.run} of ${state.runs}`}
          </label>
          <progress id="bench-progress" max={1} value={progress} />
        </div>
      )}
      {state.kind === 'error' && (
        <p className="bench-live__note bench-live__note--fail" role="alert">
          The run stopped: {state.message}
        </p>
      )}
      {done && (
        <>
          <div className="sc-grid3">
            <ThroughputCard
              title="Replay throughput"
              ops={done.ops}
              mergeline={done.mergeline.localMs}
              yjs={done.yjs.localMs}
              resolutionMs={done.timerResolutionMs}
              note={`median of ${done.runs} runs in this browser`}
            />
            <ThroughputCard
              title="Remote apply throughput"
              ops={done.ops}
              mergeline={done.mergeline.remoteMs}
              yjs={done.yjs.remoteMs}
              resolutionMs={done.timerResolutionMs}
              note="per-edit updates applied to a second replica"
            />
            <SizeCard mergeline={done.mergeline} yjs={done.yjs} />
          </div>
          <div className="sc-grid-chart">
            <ChartCard
              title="Cumulative replay time"
              subtitle={`ms against operations applied, this browser's median run`}
              mergeline={done.mergeline}
              yjs={done.yjs}
            />
            <RunsCard
              mergeline={done.mergeline}
              yjs={done.yjs}
              footer={<>Measured in {browserName()} through the app’s TypeScript wrapper.</>}
            />
          </div>
        </>
      )}
    </section>
  );
}
