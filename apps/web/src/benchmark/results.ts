/**
 * Benchmark results: the published run of the Node harness (`packages/crdt-wasm/bench`), read
 * from its JSON output, and the numbers both views derive from a run.
 */

/** `[operations applied, milliseconds since the replay started]`. */
export type CurvePoint = readonly [number, number];

/** One engine on one trace. */
export interface EngineResult {
  /** Time to replay the whole trace into one replica, per run. */
  readonly localMs: readonly number[];
  /** Time to apply every per-edit update to a second replica, per run. */
  readonly remoteMs: readonly number[];
  /** Time to load the whole document from one update, per run (not measured in the browser). */
  readonly loadMs: readonly number[];
  /** Size of the whole document encoded as one update. */
  readonly stateBytes: number;
  /** Sum of the per-edit updates. */
  readonly updateBytes: number;
  /**
   * Growth after one replay, absent in browsers. The two parts are measured differently:
   * `wasmBytes` is the growth of WebAssembly linear memory, which only grows (a high-water mark);
   * `heapBytes` is the JavaScript heap after a forced garbage collection.
   */
  readonly memory?: { readonly wasmBytes: number; readonly heapBytes: number } | undefined;
  /** Cumulative local replay time of the median run. */
  readonly curve: readonly CurvePoint[];
}

export interface TraceResult {
  readonly name: string;
  readonly ops: number;
  readonly mergeline: EngineResult;
  readonly yjs: EngineResult;
}

export interface Machine {
  readonly cpu: string;
  readonly threads: number;
  readonly memoryGiB: number;
  readonly os: string;
  readonly node: string;
  readonly rustc: string;
  readonly wasmBindgen: string;
  readonly yjs: string;
}

export interface PublishedResults {
  readonly schema: 1;
  /** Day of the run, `YYYY-MM-DD`. */
  readonly date: string;
  readonly machine: Machine;
  readonly traces: readonly TraceResult[];
}

class ResultsError extends Error {}

function fail(path: string, expected: string): never {
  throw new ResultsError(`Benchmark results: ${path} should be ${expected}`);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function num(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(path, 'a non-negative number');
  }
  return value;
}

function str(value: unknown, path: string): string {
  if (typeof value !== 'string' || value === '') fail(path, 'a non-empty string');
  return value;
}

function nums(value: unknown, path: string): number[] {
  if (!Array.isArray(value) || value.length === 0) fail(path, 'a non-empty list of numbers');
  return value.map((item, index) => num(item, `${path}[${index}]`));
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) fail(path, 'an object');
  return value;
}

function curve(value: unknown, path: string): CurvePoint[] {
  if (!Array.isArray(value) || value.length === 0) fail(path, 'a non-empty list of points');
  let last: CurvePoint = [0, 0];
  return value.map((point, index) => {
    if (!Array.isArray(point) || point.length !== 2) fail(`${path}[${index}]`, 'a pair');
    const next: CurvePoint = [
      num(point[0], `${path}[${index}][0]`),
      num(point[1], `${path}[${index}][1]`),
    ];
    if (next[0] < last[0] || next[1] < last[1]) fail(`${path}[${index}]`, 'cumulative');
    last = next;
    return next;
  });
}

/** Checks one engine's entry; `memory` is optional (browser runs cannot measure it). */
export function parseEngine(value: unknown, path: string): EngineResult {
  const entry = record(value, path);
  const memory =
    entry.memory === undefined
      ? undefined
      : (() => {
          const m = record(entry.memory, `${path}.memory`);
          return {
            wasmBytes: num(m.wasmBytes, `${path}.memory.wasmBytes`),
            heapBytes: num(m.heapBytes, `${path}.memory.heapBytes`),
          };
        })();
  return {
    localMs: nums(entry.localMs, `${path}.localMs`),
    remoteMs: nums(entry.remoteMs, `${path}.remoteMs`),
    loadMs: Array.isArray(entry.loadMs) ? nums(entry.loadMs, `${path}.loadMs`) : [],
    stateBytes: num(entry.stateBytes, `${path}.stateBytes`),
    updateBytes: num(entry.updateBytes, `${path}.updateBytes`),
    memory,
    curve: curve(entry.curve, `${path}.curve`),
  };
}

/** Checks the harness output; throws a descriptive error when it does not fit. */
export function parseResults(value: unknown): PublishedResults {
  const root = record(value, 'root');
  if (root.schema !== 1) fail('schema', '1');
  const date = str(root.date, 'date');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail('date', 'YYYY-MM-DD');
  const m = record(root.machine, 'machine');
  if (!Array.isArray(root.traces) || root.traces.length === 0) fail('traces', 'a non-empty list');
  return {
    schema: 1,
    date,
    machine: {
      cpu: str(m.cpu, 'machine.cpu'),
      threads: num(m.threads, 'machine.threads'),
      memoryGiB: num(m.memoryGiB, 'machine.memoryGiB'),
      os: str(m.os, 'machine.os'),
      node: str(m.node, 'machine.node'),
      rustc: str(m.rustc, 'machine.rustc'),
      wasmBindgen: str(m.wasmBindgen, 'machine.wasmBindgen'),
      yjs: str(m.yjs, 'machine.yjs'),
    },
    traces: root.traces.map((item: unknown, index) => {
      const trace = record(item, `traces[${index}]`);
      return {
        name: str(trace.name, `traces[${index}].name`),
        ops: num(trace.ops, `traces[${index}].ops`),
        mergeline: parseEngine(trace.mergeline, `traces[${index}].mergeline`),
        yjs: parseEngine(trace.yjs, `traces[${index}].yjs`),
      };
    }),
  };
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/** Bytes of memory an engine grew by, when measured. */
export const memoryBytes = (result: EngineResult): number | undefined =>
  result.memory ? result.memory.wasmBytes + result.memory.heapBytes : undefined;

/** A median run that lasted fewer steps of its clock than this is not turned into a rate. */
export const MIN_TIMER_STEPS = 20;

/**
 * Operations per second of the median run, or undefined when that run was too short to time:
 * it took no measurable time, or fewer than {@link MIN_TIMER_STEPS} steps of a clock whose
 * smallest step is `resolutionMs`.
 */
export function opsPerSecond(
  ops: number,
  times: readonly number[],
  resolutionMs = 0,
): number | undefined {
  const ms = median(times);
  if (!(ms > 0) || ms < MIN_TIMER_STEPS * resolutionMs) return undefined;
  return ops / (ms / 1000);
}

/** How Mergeline compares with Yjs on one measure, in words: `8.1× faster`, `34 % less`. */
export function comparison(
  mergeline: number,
  yjs: number,
  better: 'higher' | 'lower',
  words: { readonly more: string; readonly less: string },
): string {
  if (mergeline <= 0 || yjs <= 0) return 'not comparable';
  const ratio = mergeline / yjs;
  if (Math.abs(ratio - 1) < 0.005) return 'same as Yjs';
  const percent = `${Math.round(Math.abs(ratio - 1) * 100)} %`;
  if (ratio > 1)
    return ratio >= 1.5 ? `${ratio.toFixed(1)}× ${words.more}` : `${percent} ${words.more}`;
  // "3.0× slower" reads better than "67 % slower"; "67 % less memory" better than "3.0× less".
  if (better === 'higher' && 1 / ratio >= 1.5) return `${(1 / ratio).toFixed(1)}× ${words.less}`;
  return `${percent} ${words.less}`;
}

/** `1.53 M`, `153 k`, `912`. */
export function compact(value: number): string {
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)} M`;
  if (value >= 1e4) return `${Math.round(value / 1e3)} k`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)} k`;
  return String(Math.round(value));
}

export const mib = (bytes: number): string => (bytes / 2 ** 20).toFixed(1);
export const kib = (bytes: number): string => Math.round(bytes / 1024).toLocaleString('en-US');
export const ms = (value: number): string =>
  value >= 100 ? Math.round(value).toLocaleString('en-US') : value.toFixed(1);
export const count = (value: number): string => value.toLocaleString('en-US');
