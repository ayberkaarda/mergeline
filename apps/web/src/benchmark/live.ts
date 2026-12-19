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
 * with the trace's final text.
 */
export function runOnce(engine: BenchEngine, trace: Trace, now: () => number): OneRun {
  const ops = trace.patches.length;
  const every = Math.max(1, Math.ceil(ops / CHECKPOINTS));
  const sender = engine.create(1, true);
  const updates: Uint8Array[] = [];
  const curve: CurvePoint[] = [];
  let start = now();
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
  const localMs = now() - start;
  const check = (doc: BenchDoc, where: string) => {
    if (doc.text() !== trace.endContent) throw new Error(`${engine.name}: wrong ${where} result`);
  };
  check(sender, 'local');
  const state = sender.encodeState();

  const remote = engine.create(2, false);
  start = now();
  for (const update of updates) remote.apply(update);
  const remoteMs = now() - start;
  check(remote, 'remote');

  const loaded = engine.create(3, false);
  start = now();
  loaded.apply(state);
  const loadMs = now() - start;
  check(loaded, 'loaded');

  sender.free();
  remote.free();
  loaded.free();
  return {
    localMs,
    remoteMs,
    loadMs,
    stateBytes: state.length,
    updateBytes: updates.reduce((sum, update) => sum + update.length, 0),
    curve,
  };
}

/** `runs` measured runs after one discarded warm-up run. */
export function runEngine(
  engine: BenchEngine,
  trace: Trace,
  runs: number,
  onRun: (run: number) => void = () => undefined,
  now: () => number = () => performance.now(),
): EngineResult {
  runOnce(engine, trace, now);
  const results: OneRun[] = [];
  for (let run = 1; run <= runs; run++) {
    results.push(runOnce(engine, trace, now));
    onRun(run);
  }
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
