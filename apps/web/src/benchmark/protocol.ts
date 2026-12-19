import { syntheticTrace } from '@mergeline/crdt-wasm/synthetic';
import { type BenchEngine, mergelineEngine, runEngines, timerResolution, yjsEngine } from './live';
import type { EngineResult } from './results';

/** Limits of a run in this browser: small enough to finish in seconds. */
export const LIVE_LIMITS = { maxOps: 200_000, maxRuns: 10 } as const;

/** Page → worker: replay a synthetic trace of `ops` patches, `runs` times per engine. */
export interface RunRequest {
  readonly type: 'run';
  readonly ops: number;
  readonly runs: number;
}

export interface LiveRun {
  readonly trace: 'synthetic';
  readonly ops: number;
  readonly runs: number;
  readonly mergeline: EngineResult;
  readonly yjs: EngineResult;
  /** Smallest step of the worker's clock, in ms; a run must last many of them to be timed. */
  readonly timerResolutionMs: number;
  /** When the run finished, ISO 8601. */
  readonly finishedAt: string;
}

/** Worker → page. */
export type BenchResponse =
  | {
      readonly type: 'progress';
      /** The engine that just finished a run, and in which trial. */
      readonly engine: BenchEngine['name'];
      readonly run: number;
      readonly runs: number;
      /** Measured runs done out of all of them, both engines together. */
      readonly done: number;
      readonly total: number;
    }
  | { readonly type: 'done'; readonly result: LiveRun }
  | { readonly type: 'error'; readonly message: string };

/** Checks a message the worker received. */
export function parseRequest(value: unknown): RunRequest {
  const request = value as Partial<RunRequest> | null;
  if (
    typeof request !== 'object' ||
    request === null ||
    request.type !== 'run' ||
    !Number.isInteger(request.ops) ||
    !Number.isInteger(request.runs) ||
    (request.ops ?? 0) < 1 ||
    (request.ops ?? 0) > LIVE_LIMITS.maxOps ||
    (request.runs ?? 0) < 1 ||
    (request.runs ?? 0) > LIVE_LIMITS.maxRuns
  ) {
    throw new Error('Not a valid benchmark request');
  }
  return { type: 'run', ops: request.ops as number, runs: request.runs as number };
}

/**
 * Runs a request and reports through `post`: progress after every measured run, then the result
 * or the error. The engines take turns within every trial (see `runEngines`). `loadCrdt` loads
 * the WebAssembly module and says whether this build has it.
 */
export async function handleRequest(
  message: unknown,
  post: (response: BenchResponse) => void,
  loadCrdt: () => Promise<boolean>,
): Promise<void> {
  try {
    const request = parseRequest(message);
    if (!(await loadCrdt())) throw new Error('This build does not include the Mergeline CRDT');
    const trace = syntheticTrace(request.ops);
    const timerResolutionMs = timerResolution();
    const [mergeline, yjs] = runEngines(
      [mergelineEngine, yjsEngine],
      trace,
      request.runs,
      (engine, run, done, total) =>
        post({ type: 'progress', engine, run, runs: request.runs, done, total }),
    );
    if (!mergeline || !yjs) throw new Error('No results');
    post({
      type: 'done',
      result: {
        trace: 'synthetic',
        ops: trace.patches.length,
        runs: request.runs,
        mergeline,
        yjs,
        timerResolutionMs,
        finishedAt: new Date().toISOString(),
      },
    });
  } catch (error) {
    post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
}
