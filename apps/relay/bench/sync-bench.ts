import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  encodeMessage,
  MessageType,
  SimulatedLink,
  SyncProvider,
  webSocketTransport,
  type TransportFactory,
} from '@mergeline/sync';
import { MemoryUpdateLog, RoomHost } from '@mergeline/sync/server';
import * as Y from 'yjs';
import { issueRoomToken } from '../src/auth.js';
import { createRelayServer } from '../src/server.js';
import { SqliteStorage } from '../src/storage/index.js';

/**
 * Sync benchmarks for docs/benchmarks.md:
 *
 * 1. Payload: bytes on the wire for typical edits (as the Update frame the provider sends) versus
 *    sending the whole document state, on documents of three sizes built by simulated typing.
 * 2. Reconnect: a client edits offline while another keeps editing; it reconnects and the time
 *    until both hold the same document is measured, plus the bytes the handshake moved. Over a
 *    real WebSocket to the relay with SQLite on disk, and over the in-memory link with a 20 ms
 *    one-way delay.
 *
 * Usage: pnpm --filter @mergeline/relay bench [iterations]
 */

const ITERATIONS = Number(process.argv[2] ?? 200);
const SECRET = 'benchmark-secret-'.padEnd(48, 'x');
const FIELD = 'content';
/** Fixed Yjs client ids of realistic size (random 32-bit numbers), so runs are comparable. */
const CLIENT_IDS = [2_654_435_761, 1_013_904_223, 3_266_489_917] as const;
const SENTENCE = 'Local-first software keeps your data on your own device and syncs it later. ';

function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Last text node of the editor fragment, creating a paragraph when needed. */
function lastText(doc: Y.Doc): Y.XmlText {
  const fragment = doc.getXmlFragment(FIELD);
  let paragraph = fragment.get(fragment.length - 1);
  if (!(paragraph instanceof Y.XmlElement)) {
    paragraph = new Y.XmlElement('paragraph');
    (paragraph as Y.XmlElement).insert(0, [new Y.XmlText()]);
    fragment.insert(fragment.length, [paragraph as Y.XmlElement]);
  }
  return (paragraph as Y.XmlElement).get(0) as Y.XmlText;
}

/** Types `chars` characters one keystroke per transaction, with typos and new paragraphs. */
function type(doc: Y.Doc, chars: number, random: () => number): void {
  let typed = 0;
  while (typed < chars) {
    const text = lastText(doc);
    if (random() < 0.04 && text.length > 0) {
      text.delete(text.length - 1, 1);
      continue;
    }
    if (text.length > 400 && random() < 0.01) {
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText()]);
      const fragment = doc.getXmlFragment(FIELD);
      fragment.insert(fragment.length, [paragraph]);
      continue;
    }
    text.insert(text.length, SENTENCE[typed % SENTENCE.length]!);
    typed++;
  }
}

const frame = (update: Uint8Array) => encodeMessage({ type: MessageType.Update, ref: 1, update });

/** A copy of `state` that continues the editing session of `clientID`. */
function resume(state: Uint8Array, clientID: number): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  // Set after loading: Yjs picks a new id if a remote update brings structs of its own id.
  doc.clientID = clientID;
  return doc;
}

/**
 * Every row starts from the same document, so its full-state column is the state that edit was
 * made on, and each edit is exactly the operations its name says.
 */
function payloadBench(): string[] {
  const rows: string[] = [];
  for (const size of [1_000, 10_000, 100_000]) {
    const base = new Y.Doc();
    base.clientID = CLIENT_IDS[2];
    type(base, size, prng(size));
    const state = Y.encodeStateAsUpdate(base);
    const full = frame(state).length;
    const edits: Array<[string, (doc: Y.Doc) => void]> = [
      ['one keystroke', (doc) => lastText(doc).insert(lastText(doc).length, 'x')],
      [
        'a word, 6 keystrokes',
        (doc) => {
          for (const char of 'words ') lastText(doc).insert(lastText(doc).length, char);
        },
      ],
      ['paste 1 KiB', (doc) => lastText(doc).insert(0, 'pasted text '.repeat(86).slice(0, 1024))],
      [
        'delete 200 chars',
        (doc) => {
          const text = lastText(doc);
          text.delete(0, Math.min(200, text.length));
        },
      ],
      ['bold a word', (doc) => lastText(doc).format(0, 5, { bold: true })],
    ];
    for (const [name, edit] of edits) {
      const doc = resume(state, base.clientID);
      let bytes = 0;
      doc.on('update', (update: Uint8Array) => (bytes += frame(update).length));
      edit(doc);
      doc.destroy();
      rows.push(
        `| ${size.toLocaleString('en')} chars | ${name} | ${bytes} B | ${kib(full)} | ` +
          `${(full / bytes).toFixed(0)}x |`,
      );
    }
    base.destroy();
  }
  return rows;
}

const kib = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`;

/** Wraps a transport factory to count frame bytes in both directions. */
function counting(factory: TransportFactory, counter: { up: number; down: number }) {
  const wrapped: TransportFactory = (handlers) => {
    const transport = factory({
      ...handlers,
      onMessage: (data) => {
        counter.down += data.length;
        handlers.onMessage(data);
      },
    });
    return {
      send: (data) => {
        counter.up += data.length;
        transport.send(data);
      },
      close: (code, reason) => transport.close(code, reason),
    };
  };
  return wrapped;
}

const fingerprint = (doc: Y.Doc) => doc.getXmlFragment(FIELD).toString();

async function until(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

interface ReconnectResult {
  times: number[];
  handshakeBytes: number[];
  fullStateBytes: number[];
}

/**
 * A and B share a document of about 10k characters. A goes offline, both type `offlineChars`
 * keystrokes, A reconnects; measured from `connect()` until both documents match and A is
 * synced.
 */
async function reconnectBench(
  makeTransport: (counter: { up: number; down: number }, docId: string) => TransportFactory,
  docId: string,
  offlineChars: number,
  token: string,
): Promise<ReconnectResult> {
  const result: ReconnectResult = { times: [], handshakeBytes: [], fullStateBytes: [] };
  const counter = { up: 0, down: 0 };
  const a = new Y.Doc();
  const b = new Y.Doc();
  a.clientID = CLIENT_IDS[0];
  b.clientID = CLIENT_IDS[1];
  const pa = new SyncProvider(a, docId, makeTransport(counter, docId), { connect: false, token });
  const pb = new SyncProvider(b, docId, makeTransport({ up: 0, down: 0 }, docId), { token });
  await pb.whenSynced();
  type(b, 10_000, prng(7));
  await until(() => pb.synced && pb.pendingUpdates === 0);
  pa.connect();
  await until(() => pa.synced && fingerprint(a) === fingerprint(b));
  const random = prng(11);
  for (let i = 0; i < ITERATIONS; i++) {
    pa.disconnect();
    type(a, offlineChars, random);
    type(b, offlineChars, random);
    await until(() => pb.synced && pb.pendingUpdates === 0);
    // What exchanging whole documents would cost: each replica's state as it is right now.
    const fullState =
      frame(Y.encodeStateAsUpdate(a)).length + frame(Y.encodeStateAsUpdate(b)).length;
    counter.up = counter.down = 0;
    const started = performance.now();
    pa.connect();
    await until(
      () =>
        pa.synced &&
        pa.pendingUpdates === 0 &&
        pb.pendingUpdates === 0 &&
        fingerprint(a) === fingerprint(b),
    );
    result.times.push(performance.now() - started);
    result.handshakeBytes.push(counter.up + counter.down);
    result.fullStateBytes.push(fullState);
  }
  await pa.destroyAsync();
  await pb.destroyAsync();
  return result;
}

function quantile(values: number[], q: number): number {
  const sorted = [...values].sort((x, y) => x - y);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
}

const median = (values: number[]) => quantile(values, 0.5);

async function main(): Promise<void> {
  console.log(`Node ${process.version}, ${ITERATIONS} reconnects per row\n`);
  console.log('| Document | Edit | Sync payload | Full state | Ratio |');
  console.log('| --- | --- | ---: | ---: | ---: |');
  for (const row of payloadBench()) console.log(row);

  // Real WebSocket relay with SQLite on disk.
  const dir = mkdtempSync(join(tmpdir(), 'mergeline-bench-'));
  const storage = new SqliteStorage(join(dir, 'bench.db'));
  await storage.migrate();
  const server = createRelayServer({ storage, tokenSecret: SECRET });
  const port = await server.listen(0, '127.0.0.1');
  const ws = (counter: { up: number; down: number }, docId: string) =>
    counting(webSocketTransport(`ws://127.0.0.1:${port}/rooms/${docId}`), counter);

  // In-memory relay over a link with 20 ms one-way delay (40 ms round trip).
  const host = new RoomHost({ log: new MemoryUpdateLog() });
  const delayed = (counter: { up: number; down: number }, docId: string) =>
    counting(
      new SimulatedLink({
        accept: (socket) => host.accept(docId, socket, `p-${Math.random()}`),
        latencyMs: 20,
      }).transport,
      counter,
    );

  const rows: string[] = [];
  for (const [name, factory, docId] of [
    ['WebSocket + SQLite (loopback)', ws, 'ws'],
    ['in-memory link, 20 ms one way', delayed, 'mem'],
  ] as const) {
    for (const chars of [20, 200]) {
      const id = `${docId}-${chars}`;
      const run = await reconnectBench(factory, id, chars, issueRoomToken(SECRET, id, 3600).token);
      rows.push(
        `| ${name} | ${chars} + ${chars} keystrokes | ${median(run.times).toFixed(1)} ms | ` +
          `${quantile(run.times, 0.95).toFixed(1)} ms | ${kib(median(run.handshakeBytes))} | ` +
          `${kib(median(run.fullStateBytes))} |`,
      );
    }
  }
  console.log(
    '\n| Transport | Offline edits (A + B) | p50 | p95 | Handshake bytes | Full state both ways |',
  );
  console.log('| --- | --- | ---: | ---: | ---: | ---: |');
  for (const row of rows) console.log(row);

  await server.close();
  await host.close();
  await storage.close();
  rmSync(dir, { recursive: true, force: true });
}

await main();
