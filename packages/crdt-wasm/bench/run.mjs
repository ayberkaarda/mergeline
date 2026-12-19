// Compares the Rust/WebAssembly Fugue CRDT with Yjs on editing traces.
//
//   pnpm --filter @mergeline/crdt-wasm bench
//
// Every (implementation, trace) pair runs in its own Node process so JIT state and heap
// growth of one run cannot leak into another. Prints a Markdown report on stdout.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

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

/** Seeded synthetic trace: a cursor that mostly types and backspaces, and sometimes jumps. */
function syntheticTrace(ops = 100_000, seed = 0x5eed) {
  let s = seed;
  const random = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x1_0000_0000;
  };
  const words = ['merge', 'line', 'replica', 'state ', 'vector', 'fugue ', 'the ', 'a ', ', '];
  const patches = [];
  let text = '';
  let cursor = 0;
  for (let i = 0; i < ops; i++) {
    const roll = random();
    if (roll < 0.05) cursor = Math.floor(random() * (text.length + 1));
    if (roll < 0.75 || text.length === 0) {
      const word =
        random() < 0.9
          ? String.fromCharCode(97 + Math.floor(random() * 26))
          : words[Math.floor(random() * words.length)];
      patches.push([cursor, 0, word]);
      text = text.slice(0, cursor) + word + text.slice(cursor);
      cursor += word.length;
    } else if (roll < 0.95 && cursor > 0) {
      patches.push([cursor - 1, 1, '']);
      text = text.slice(0, cursor - 1) + text.slice(cursor);
      cursor -= 1;
    } else {
      const pos = Math.floor(random() * text.length);
      const len = Math.min(1 + Math.floor(random() * 20), text.length - pos);
      if (len === 0) continue;
      patches.push([pos, len, '']);
      text = text.slice(0, pos) + text.slice(pos + len);
      if (cursor > pos) cursor = Math.max(pos, cursor - len);
    }
  }
  return { name: 'synthetic', patches, endContent: text };
}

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
    let t = performance.now();
    for (const [pos, del, ins] of trace.patches) {
      if (del > 0) updates.push(doc.delete(pos, del));
      if (ins !== '') updates.push(doc.insert(pos, ins));
    }
    localTimes.push(performance.now() - t);
    if (doc.text() !== trace.endContent) throw new Error(`${implName}: wrong local result`);

    const state = doc.encodeState();
    const updateBytes = updates.reduce((sum, u) => sum + (u?.length ?? 0), 0);

    const remote = impl.create(2);
    t = performance.now();
    for (const u of updates) if (u && u.length > 0) remote.apply(u);
    remoteTimes.push(performance.now() - t);
    if (remote.text() !== trace.endContent) throw new Error(`${implName}: wrong remote result`);

    const loaded = impl.create(3);
    t = performance.now();
    loaded.apply(state);
    loadTimes.push(performance.now() - t);
    if (loaded.text() !== trace.endContent) throw new Error(`${implName}: wrong loaded result`);

    if (last) {
      result = { ops, stateBytes: state.length, updateBytes, heap, wasm };
    }
    doc.free();
    remote.free();
    loaded.free();
  }
  return {
    ...result,
    localMs: median(localTimes),
    remoteMs: median(remoteTimes),
    loadMs: median(loadTimes),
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

function rustVersion() {
  const out = spawnSync('rustc', ['--version'], { encoding: 'utf8', cwd: packageDir });
  return out.status === 0 ? out.stdout.trim() : 'unknown';
}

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

async function main() {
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
}

if (process.argv[2] === '--child') {
  const result = await child(process.argv[3], process.argv[4]);
  process.stdout.write(JSON.stringify(result));
} else {
  await main();
}
