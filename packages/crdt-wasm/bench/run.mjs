// Compares the Rust/WebAssembly Fugue CRDT with Yjs on editing traces.
//
//   pnpm --filter @mergeline/crdt-wasm bench
//   pnpm --filter @mergeline/crdt-wasm bench:publish   also writes bench/results.json
//
// Every (implementation, trace) pair runs in its own Node process so JIT state and heap
// growth of one run cannot leak into another. Prints a Markdown report on stdout; with
// `--json <file>` it also writes every run, with the machine and date, as JSON. The web app's
// benchmark page shows that file.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { syntheticTrace } from './synthetic.mjs';

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const traceDir = join(packageDir, 'dist', 'traces');

// Real trace: Martin Kleppmann's editing trace of a LaTeX paper (automerge-perf), as
// redistributed in josephg/editing-traces under CC BY 4.0. Pinned by commit and hash.
const PAPER = {
  name: 'automerge-paper',
  url: 'https://raw.githubusercontent.com/josephg/editing-traces/dfcb07e8fa793b9b04f2387997e0841b3a0bf628/sequential_traces/automerge-paper.json.gz',
  sha256: '42c0ff1720c0cad77077e190e36135c9cab9f7bbc266351c0a7fe4981c6a1546',
};

const RUNS = { synthetic: 5, 'automerge-paper': 3 };
/** Points of the cumulative local-replay time recorded per run. */
const CHECKPOINTS = 40;

async function paperTrace() {
  mkdirSync(traceDir, { recursive: true });
  const file = join(traceDir, `${PAPER.name}.json.gz`);
  if (!existsSync(file)) {
    const response = await fetch(PAPER.url);
    if (!response.ok) throw new Error(`Downloading the trace failed: ${response.status}`);
    writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  }
  const bytes = readFileSync(file);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== PAPER.sha256) throw new Error(`Trace hash mismatch: ${digest}`);
  const data = JSON.parse(gunzipSync(bytes).toString('utf8'));
  const patches = data.txns.flatMap((txn) => txn.patches);
  return { name: PAPER.name, patches, endContent: data.endContent };
}

async function loadTrace(name) {
  return name === 'synthetic' ? syntheticTrace() : paperTrace();
}

async function loadOwn() {
  const glue = await import('../dist/wasm/mergeline_crdt.js');
  const wasm = readFileSync(join(packageDir, 'dist', 'wasm', 'mergeline_crdt_bg.wasm'));
  const exports = glue.initSync({ module: wasm });
  return {
    memory: () => exports.memory.buffer.byteLength,
    create: (replica) => {
      const doc = new glue.WasmDoc(replica);
      return {
        insert: (pos, text) => doc.insert(pos, text),
        delete: (pos, len) => doc.delete(pos, len),
        text: () => doc.text(),
        encodeState: () => doc.encodeUpdateSince(new Uint8Array()),
        // Receivers only integrate; nothing is re-encoded (no listener, as for Yjs).
        apply: (update) => doc.applyUpdateQuiet(update),
        free: () => doc.free(),
      };
    },
  };
}

async function loadYjs() {
  const Y = await import('yjs');
  return {
    memory: () => 0,
    create: (replica, { sender = false } = {}) => {
      const doc = new Y.Doc();
      doc.clientID = replica;
      const text = doc.getText('t');
      let last = null;
      // Only the editing replica listens: the listener makes Yjs encode one update per
      // transaction, which is what the other implementation returns from every edit.
      // Receivers have no listener, so they only integrate.
      if (sender) {
        doc.on('update', (update) => {
          last = update;
        });
      }
      const take = () => {
        const u = last;
        last = null;
        return u;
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
}

const round = (n, digits = 3) => Math.round(n * 10 ** digits) / 10 ** digits;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function heapUsed() {
  globalThis.gc?.();
  globalThis.gc?.();
  return process.memoryUsage().heapUsed;
}

async function child(implName, traceName) {
  const trace = await loadTrace(traceName);
  const impl = implName === 'own' ? await loadOwn() : await loadYjs();
  const ops = trace.patches.length;
  const localTimes = [];
  const remoteTimes = [];
  const loadTimes = [];
  /** Cumulative local-replay time per run: `[ops applied, ms]` pairs. */
  const curves = [];

  // Memory: one replay in a fresh process, keeping nothing but the document alive.
  const heapBefore = heapUsed();
  const wasmBefore = impl.memory();
  const probe = impl.create(9, { sender: true });
  for (const [pos, del, ins] of trace.patches) {
    if (del > 0) probe.delete(pos, del);
    if (ins !== '') probe.insert(pos, ins);
  }
  const heap = heapUsed() - heapBefore;
  const wasm = impl.memory() - wasmBefore;
  probe.free();

  let result;
  for (let run = 0; run < RUNS[traceName]; run++) {
    const last = run === RUNS[traceName] - 1;
    const doc = impl.create(1, { sender: true });
    const updates = [];
    const every = Math.ceil(ops / CHECKPOINTS);
    const curve = [];
    let t = performance.now();
    for (let i = 0; i < ops; i++) {
      const [pos, del, ins] = trace.patches[i];
      if (del > 0) updates.push(doc.delete(pos, del));
      if (ins !== '') updates.push(doc.insert(pos, ins));
      if ((i + 1) % every === 0 || i + 1 === ops) curve.push([i + 1, performance.now() - t]);
    }
    // Rounded as published, so the printed table and the JSON agree to the last digit.
    localTimes.push(round(performance.now() - t));
    curves.push(curve);
    if (doc.text() !== trace.endContent) throw new Error(`${implName}: wrong local result`);

    const state = doc.encodeState();
    const updateBytes = updates.reduce((sum, u) => sum + (u?.length ?? 0), 0);

    const remote = impl.create(2);
    t = performance.now();
    for (const u of updates) if (u && u.length > 0) remote.apply(u);
    remoteTimes.push(round(performance.now() - t));
    if (remote.text() !== trace.endContent) throw new Error(`${implName}: wrong remote result`);

    const loaded = impl.create(3);
    t = performance.now();
    loaded.apply(state);
    loadTimes.push(round(performance.now() - t));
    if (loaded.text() !== trace.endContent) throw new Error(`${implName}: wrong loaded result`);

    if (last) {
      result = { ops, stateBytes: state.length, updateBytes, heap, wasm };
    }
    doc.free();
    remote.free();
    loaded.free();
  }
  const medianRun = localTimes.indexOf(median(localTimes));
  return {
    ...result,
    localMs: median(localTimes),
    remoteMs: median(remoteTimes),
    loadMs: median(loadTimes),
    runs: { localMs: localTimes, remoteMs: remoteTimes, loadMs: loadTimes },
    curve: curves[medianRun].map(([at, ms]) => [at, Math.round(ms * 1000) / 1000]),
  };
}

function runChild(impl, trace) {
  const out = spawnSync(
    process.execPath,
    ['--expose-gc', fileURLToPath(import.meta.url), '--child', impl, trace],
    { encoding: 'utf8', maxBuffer: 1 << 24 },
  );
  if (out.status !== 0) throw new Error(`${impl}/${trace} failed:\n${out.stderr}`);
  return JSON.parse(out.stdout);
}

function version(command) {
  const out = spawnSync(command, ['--version'], { encoding: 'utf8', cwd: packageDir });
  return out.status === 0 ? out.stdout.trim() : 'unknown';
}

const rustVersion = () => version('rustc');

async function yjsVersion() {
  const pkg = JSON.parse(
    readFileSync(join(packageDir, 'node_modules', 'yjs', 'package.json'), 'utf8'),
  );
  return pkg.version;
}

const fmt = (n, digits = 0) =>
  n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const kib = (bytes) => `${fmt(bytes / 1024, 1)} KiB`;
const mib = (bytes) => `${fmt(bytes / 1024 / 1024, 1)} MiB`;

/** Everything the run measured, for the web app's benchmark page. */
async function results(rows) {
  const cpus = os.cpus();
  const traces = [...new Set(rows.map((r) => r.trace))].map((trace) => {
    const of = (impl) => rows.find((r) => r.trace === trace && r.impl === impl);
    const entry = (r) => ({
      localMs: r.runs.localMs.map((ms) => round(ms)),
      remoteMs: r.runs.remoteMs.map((ms) => round(ms)),
      loadMs: r.runs.loadMs.map((ms) => round(ms)),
      stateBytes: r.stateBytes,
      updateBytes: r.updateBytes,
      memory: { wasmBytes: r.impl === 'own' ? r.wasm : 0, heapBytes: Math.max(r.heap, 0) },
      curve: r.curve,
    });
    return { name: trace, ops: of('own').ops, mergeline: entry(of('own')), yjs: entry(of('yjs')) };
  });
  return {
    schema: 1,
    date: new Date().toISOString().slice(0, 10),
    machine: {
      cpu: cpus[0]?.model.trim() ?? 'unknown',
      threads: cpus.length,
      memoryGiB: Math.round(os.totalmem() / 2 ** 30),
      os: os.version(),
      node: process.version,
      rustc: rustVersion(),
      wasmBindgen: version('wasm-bindgen'),
      yjs: await yjsVersion(),
    },
    traces,
  };
}

async function main() {
  const jsonFlag = process.argv.indexOf('--json');
  const jsonFile = jsonFlag > -1 ? process.argv[jsonFlag + 1] : undefined;
  const rows = [];
  for (const trace of ['synthetic', 'automerge-paper']) {
    for (const impl of ['own', 'yjs']) {
      const r = runChild(impl, trace);
      rows.push({ trace, impl, ...r });
      console.error(`${trace} / ${impl}: done`);
    }
  }
  const label = { own: 'mergeline-crdt (Wasm)', yjs: 'Yjs' };
  const lines = [
    `Machine: ${os.cpus()[0]?.model.trim()}, ${fmt(os.totalmem() / 2 ** 30)} GiB RAM, ` +
      `${os.type()} ${os.release()}; Node ${process.version}; ${rustVersion()}; ` +
      `Yjs ${await yjsVersion()}.`,
    '',
    '| Trace | Implementation | Ops | Local ops/s | Remote ops/s | Load state | Encoded state | Sum of per-op updates | Memory |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const r of rows) {
    const memory =
      r.impl === 'own'
        ? `${mib(r.wasm)} linear + ${mib(Math.max(r.heap, 0))} JS`
        : `${mib(r.heap)} JS`;
    lines.push(
      `| ${r.trace} | ${label[r.impl]} | ${fmt(r.ops)} | ${fmt(r.ops / (r.localMs / 1000))} | ` +
        `${fmt(r.ops / (r.remoteMs / 1000))} | ${fmt(r.loadMs, 1)} ms | ${kib(r.stateBytes)} | ` +
        `${kib(r.updateBytes)} | ${memory} |`,
    );
  }
  console.log(lines.join('\n'));
  if (jsonFile) {
    writeFileSync(jsonFile, `${JSON.stringify(await results(rows), null, 2)}\n`);
    console.error(`wrote ${jsonFile}`);
  }
}

if (process.argv[2] === '--child') {
  const result = await child(process.argv[3], process.argv[4]);
  process.stdout.write(JSON.stringify(result));
} else {
  await main();
}
