import { WasmTextDoc } from '@mergeline/crdt-wasm';
import type { Trace } from '@mergeline/crdt-wasm/synthetic';
import * as Y from 'yjs';
import { type CurvePoint, type EngineResult, median } from './results';

/** One replica as the benchmark drives it. */
interface BenchDoc {
  /** Each edit returns the update a synced editor would send, if any. */
  insert(pos: number, text: string): Uint8Array | undefined;
  delete(pos: number, len: number): Uint8Array | undefined;
  text(): string;
  encodeState(): Uint8Array;
  apply(update: Uint8Array): void;
  free(): void;
}

export interface BenchEngine {
  readonly name: 'mergeline' | 'yjs';
  /** The sending replica produces updates; receivers only integrate. */
  create(replica: number, sender: boolean): BenchDoc;
}

/** The Mergeline CRDT through its TypeScript wrapper, as the app uses it. */
export const mergelineEngine: BenchEngine = {
  name: 'mergeline',
  create(replica, sender) {
    const doc = new WasmTextDoc(replica);
    let last: Uint8Array | undefined;
    // Without a listener, applying an update takes the quiet path and encodes nothing.
    if (sender) doc.onUpdate((update) => (last = update));
    const take = () => {
      const update = last;
      last = undefined;
      return update;
    };
    return {
      insert: (pos, text) => (doc.insert(pos, text), take()),
      delete: (pos, len) => (doc.delete(pos, len), take()),
      text: () => doc.text(),
      encodeState: () => doc.encodeUpdateSince(),
      apply: (update) => doc.applyUpdate(update),
      free: () => doc.destroy(),
    };
  },
};

/** Yjs with a `Y.Text`; the sender's update listener makes it encode one update per edit. */
export const yjsEngine: BenchEngine = {
  name: 'yjs',
  create(replica, sender) {
    const doc = new Y.Doc();
    doc.clientID = replica;
    const text = doc.getText('t');
    let last: Uint8Array | undefined;
    if (sender) doc.on('update', (update: Uint8Array) => (last = update));
    const take = () => {
      const update = last;
      last = undefined;
      return update;
    };
    return {
      insert: (pos, value) => (text.insert(pos, value), take()),
      delete: (pos, len) => (text.delete(pos, len), take()),
      text: () => text.toString(),
      encodeState: () => Y.encodeStateAsUpdate(doc),
      apply: (update) => Y.applyUpdate(doc, update),
      free: () => doc.destroy(),
    };
  },
};

/** Points of the cumulative replay time recorded per run. */
const CHECKPOINTS = 40;

interface OneRun {
  readonly localMs: number;
  readonly remoteMs: number;
  readonly loadMs: number;
  readonly stateBytes: number;
  readonly updateBytes: number;
  readonly curve: CurvePoint[];
}

/**
 * One run, as the Node harness does it: replay every patch into a sending replica, apply every
 * per-edit update to a second replica, load the whole state into a third. Every replica must end
 * with the trace's final text. Each replica is freed even when the run fails.
 */
export function runOnce(engine: BenchEngine, trace: Trace, now: () => number): OneRun {
  const ops = trace.patches.length;
  const every = Math.max(1, Math.ceil(ops / CHECKPOINTS));
  const check = (doc: BenchDoc, where: string) => {
    if (doc.text() !== trace.endContent) throw new Error(`${engine.name}: wrong ${where} result`);
  };
  const updates: Uint8Array[] = [];
  const curve: CurvePoint[] = [];
  let localMs: number;
  let state: Uint8Array;
  const sender = engine.create(1, true);
  try {
    const start = now();
    for (let i = 0; i < ops; i++) {
      const [pos, del, ins] = trace.patches[i] as Trace['patches'][number];
      if (del > 0) {
        const update = sender.delete(pos, del);
        if (update) updates.push(update);
      }
      if (ins !== '') {
        const update = sender.insert(pos, ins);
        if (update) updates.push(update);
      }
      if ((i + 1) % every === 0 || i + 1 === ops) curve.push([i + 1, now() - start]);
    }
    localMs = now() - start;
    check(sender, 'local');
    state = sender.encodeState();
  } finally {
    sender.free();
  }

  let remoteMs: number;
  const remote = engine.create(2, false);
  try {
    const start = now();
    for (const update of updates) remote.apply(update);
    remoteMs = now() - start;
    check(remote, 'remote');
  } finally {
    remote.free();
  }

  let loadMs: number;
  const loaded = engine.create(3, false);
  try {
    const start = now();
    loaded.apply(state);
    loadMs = now() - start;
    check(loaded, 'loaded');
  } finally {
    loaded.free();
  }

  return {
    localMs,
    remoteMs,
    loadMs,
    stateBytes: state.length,
    updateBytes: updates.reduce((sum, update) => sum + update.length, 0),
    curve,
  };
}

/** Called after every measured run: which engine, which trial, and how far the whole job is. */
export type RunProgress = (
  engine: BenchEngine['name'],
  trial: number,
  done: number,
  total: number,
) => void;

/**
 * `runs` measured trials after one discarded warm-up run per engine. Every trial runs each
 * engine once, and the order alternates from trial to trial, so whatever the first engine leaves
 * behind in the shared worker (garbage, JIT state, a warmer CPU) does not always land on the
 * same one.
 */
export function runEngines(
  engines: readonly BenchEngine[],
  trace: Trace,
  runs: number,
  onRun: RunProgress = () => undefined,
  now: () => number = () => performance.now(),
): EngineResult[] {
  for (const engine of engines) runOnce(engine, trace, now);
  const results = engines.map((): OneRun[] => []);
  const total = runs * engines.length;
  let done = 0;
  for (let trial = 1; trial <= runs; trial++) {
    const order = engines.map((_, index) => index);
    if (trial % 2 === 0) order.reverse();
    for (const index of order) {
      const engine = engines[index] as BenchEngine;
      results[index]?.push(runOnce(engine, trace, now));
      onRun(engine.name, trial, ++done, total);
    }
  }
  return results.map(summarize);
}

function summarize(results: readonly OneRun[]): EngineResult {
  const localMs = results.map((result) => result.localMs);
  const medianRun = results[localMs.indexOf(median(localMs))] ?? results[0];
  if (!medianRun) throw new Error('No runs');
  return {
    localMs,
    remoteMs: results.map((result) => result.remoteMs),
    loadMs: results.map((result) => result.loadMs),
    stateBytes: medianRun.stateBytes,
    updateBytes: medianRun.updateBytes,
    curve: medianRun.curve,
  };
}

/**
 * The smallest step of `now` seen over a few ticks: browsers coarsen `performance.now()`, to
 * 0.1 ms or (with fingerprinting protection) much more. 0 when no step shows up in time.
 */
export function timerResolution(now: () => number = () => performance.now()): number {
  let smallest = Infinity;
  let last = now();
  const deadline = Date.now() + 200;
  for (let steps = 0; steps < 10 && Date.now() < deadline;) {
    const value = now();
    if (value > last) {
      smallest = Math.min(smallest, value - last);
      last = value;
      steps++;
    }
  }
  return Number.isFinite(smallest) ? smallest : 0;
}
