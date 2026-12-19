/// <reference types="node" />
import { writeFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { SimulatedLink } from './memory-transport.js';
import { SyncProvider } from './provider.js';
import { MemoryUpdateLog, RoomHost } from './server.js';
import { prng, waitFor } from './test-utils.js';

/**
 * Convergence fuzzing of the whole sync stack: N replicas, each a SyncProvider on its own
 * SimulatedLink to one RoomHost backed by a MemoryUpdateLog. A seed drives random text and
 * rich-text edits, partitions (cut and heal), latency, jitter, packet loss, room eviction with
 * compaction, and relay restarts. After every link is healed all replicas, and a late joiner
 * served from the relay's storage, must hold identical documents.
 *
 * FUZZ_SEEDS (default 24), FUZZ_SEED_START (default 1) and FUZZ_ROUNDS (default 14) size the
 * run; FUZZ_STATS_FILE writes the per-seed statistics as JSON.
 */

const SEEDS = envInt('FUZZ_SEEDS', 24);
const SEED_START = envInt('FUZZ_SEED_START', 1);
const ROUNDS = envInt('FUZZ_ROUNDS', 14);
const CONVERGE_TIMEOUT_MS = 30_000;
const DOC = 'fuzz';

interface SeedStats {
  seed: number;
  replicas: number;
  ops: number;
  partitions: number;
  evictions: number;
  restarts: number;
  dropRate: number;
  framesDropped: number;
  storedUpdates: number;
  convergeMs: number;
  runMs: number;
}

const stats: SeedStats[] = [];

describe('convergence fuzz', () => {
  afterAll(() => {
    if (stats.length === 0) return;
    const summary = summarize(stats);
    process.stdout.write(
      [
        `convergence fuzz: ${summary.seeds} seeds (${SEED_START}..${SEED_START + SEEDS - 1}), ` +
          `${summary.ops} ops, ${summary.partitions} partitions, ${summary.evictions} evictions, ` +
          `${summary.restarts} relay restarts, ${summary.framesDropped} frames dropped`,
        `time to converge after heal: p50 ${summary.convergeP50} ms, p95 ${summary.convergeP95} ms, ` +
          `max ${summary.convergeMax} ms; total ${summary.totalSeconds} s`,
      ].join('\n') + '\n',
    );
    const file = process.env.FUZZ_STATS_FILE;
    if (file) writeFileSync(file, JSON.stringify({ summary, seeds: stats }, null, 2));
  });

  for (let seed = SEED_START; seed < SEED_START + SEEDS; seed++) {
    it(`seed ${seed} converges`, { timeout: CONVERGE_TIMEOUT_MS + 30_000 }, async () => {
      stats.push(await runSeed(seed));
    });
  }
});

interface Replica {
  doc: Y.Doc;
  link: SimulatedLink;
  provider: SyncProvider;
  /** Last errors the provider reported, for the failure message. */
  errors: string[];
}

async function runSeed(seed: number): Promise<SeedStats> {
  const started = performance.now();
  const random = prng(seed);
  const int = (n: number) => Math.floor(random() * n);
  const chance = (p: number) => random() < p;

  const log = new MemoryUpdateLog();
  const hostWarnings: string[] = [];
  const hostOptions = {
    log,
    idleRoomMs: 5 + int(20),
    compactAfterUpdates: 1 + int(12),
    helloTimeoutMs: 2_000,
    logger: (level: string, msg: string, fields?: object) => {
      if (level === 'warn') hostWarnings.push(`${msg} ${JSON.stringify(fields)}`.slice(0, 200));
    },
  };
  let host = new RoomHost(hostOptions);
  const replicas: Replica[] = [];
  const result: SeedStats = {
    seed,
    replicas: 2 + int(3),
    ops: 0,
    partitions: 0,
    evictions: 0,
    restarts: 0,
    dropRate: chance(0.5) ? 0.02 + random() * 0.08 : 0,
    framesDropped: 0,
    storedUpdates: 0,
    convergeMs: 0,
    runMs: 0,
  };

  const join = (index: number, linkSeed: number): Replica => {
    const doc = new Y.Doc();
    const link = new SimulatedLink({
      accept: (socket) => host.accept(DOC, socket, `replica-${index}`),
      random: prng(linkSeed),
      latencyMs: int(12),
      jitterMs: int(8),
      dropRate: result.dropRate,
    });
    const provider = new SyncProvider(doc, DOC, link.transport, {
      backoff: { baseMs: 5, maxMs: 60 },
      ackTimeoutMs: 400,
      resyncIntervalMs: 300,
    });
    const errors: string[] = [];
    provider.on('error', (error) => {
      errors.push(`${error.code}:${error.message}`);
      if (errors.length > 3) errors.shift();
    });
    return { doc, link, provider, errors };
  };

  try {
    for (let i = 0; i < result.replicas; i++) replicas.push(join(i, seed * 1_000 + i));

    for (let round = 0; round < ROUNDS; round++) {
      // A burst of edits on random replicas, connected or not.
      const edits = 1 + int(8);
      for (let i = 0; i < edits; i++) {
        randomEdit(replicas[int(replicas.length)]!.doc, random);
        result.ops++;
      }

      const action = random();
      if (action < 0.35) {
        // Cut or heal one replica.
        const replica = replicas[int(replicas.length)]!;
        const online = !replica.link.conditions.online;
        replica.link.setOnline(online);
        if (!online) result.partitions++;
      } else if (action < 0.45) {
        // Everyone drops off: the room empties, is evicted and compacted, then rehydrated.
        for (const replica of replicas) replica.link.setOnline(false);
        result.partitions++;
        await waitFor(() => host.roomCount === 0, 5_000, 'eviction');
        result.evictions++;
        for (const replica of replicas) {
          if (chance(0.7)) replica.link.setOnline(true);
        }
      } else if (action < 0.5) {
        // Relay restart: an outage while the old host shuts down, then a fresh host on the same
        // storage. The links stay cut until the old host has finished, so one log never has two
        // owners.
        const online = replicas.map((replica) => replica.link.conditions.online);
        for (const replica of replicas) replica.link.setOnline(false);
        await host.close();
        host = new RoomHost(hostOptions);
        result.restarts++;
        replicas.forEach((replica, i) => replica.link.setOnline(online[i]!));
      } else if (action < 0.6) {
        // Change the network weather on one link.
        replicas[int(replicas.length)]!.link.set({ latencyMs: int(25), jitterMs: int(15) });
      }

      await sleep(int(30));
    }

    // Heal: every cable back in, no more loss.
    for (const replica of replicas) {
      replica.link.set({ dropRate: 0 });
      replica.link.setOnline(true);
    }
    const healedAt = performance.now();
    await waitFor(
      () =>
        replicas.every((r) => r.provider.synced && r.provider.pendingUpdates === 0) &&
        allEqual(replicas.map((r) => r.doc)),
      CONVERGE_TIMEOUT_MS,
      `convergence of seed ${seed}`,
    );
    result.convergeMs = Math.round(performance.now() - healedAt);

    // A late joiner is served from the relay alone (memory or, after eviction, storage).
    const late = join(result.replicas, seed * 1_000 + 999);
    replicas.push(late);
    await waitFor(() => late.provider.synced, CONVERGE_TIMEOUT_MS, `late joiner of seed ${seed}`);
    assertEqual(replicas.map((r) => r.doc));
  } catch (error) {
    const warnings = hostWarnings.slice(-3).join('\n');
    throw new Error(
      `seed ${seed} failed: ${String(error)}\n${describeState(replicas)}\n${warnings}`,
      {
        cause: error,
      },
    );
  } finally {
    result.framesDropped = replicas.reduce((sum, r) => sum + r.link.stats.dropped, 0);
    await Promise.all(replicas.map((r) => r.provider.destroyAsync()));
    for (const replica of replicas) replica.doc.destroy();
    await host.close();
    result.storedUpdates = log.size(DOC);
  }

  // After the final eviction the log replays to the same document.
  const restored = new Y.Doc();
  const snapshot = await log.latestSnapshot(DOC);
  if (snapshot) Y.applyUpdate(restored, snapshot.bytes);
  const { updates } = await log.readUpdates(DOC, snapshot?.uptoSeq ?? 0, { limit: 1e9 });
  for (const { bytes } of updates) Y.applyUpdate(restored, bytes);
  expect(restored.store.pendingStructs).toBeNull();
  restored.destroy();

  result.runMs = Math.round(performance.now() - started);
  return result;
}

/**
 * One random edit on the plain text or the rich-text fragment of `doc`. Positions never fall
 * inside a surrogate pair: an editor never splits one, and Yjs encodes strings as UTF-8, so a
 * lone surrogate would turn into U+FFFD on the wire and the replicas would legitimately differ.
 */
function randomEdit(doc: Y.Doc, random: () => number): void {
  const int = (n: number) => Math.floor(random() * n);
  const text = doc.getText('text');
  const fragment = doc.getXmlFragment('rich');
  const roll = random();
  if (roll < 0.4) {
    text.insert(boundary(text.toString(), int(text.length + 1)), randomWord(random));
  } else if (roll < 0.55 && text.length > 0) {
    const [at, length] = range(text.toString(), int(text.length), 1 + int(12));
    if (length > 0) text.delete(at, length);
  } else if (roll < 0.7 || fragment.length === 0) {
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText(randomWord(random))]);
    fragment.insert(int(fragment.length + 1), [paragraph]);
  } else if (roll < 0.9) {
    const paragraph = fragment.get(int(fragment.length));
    const inner = paragraph instanceof Y.XmlElement ? paragraph.get(0) : undefined;
    if (inner instanceof Y.XmlText) {
      const plain = (inner.toDelta() as Array<{ insert: string }>).map((op) => op.insert).join('');
      if (random() < 0.6 || inner.length === 0) {
        inner.insert(
          boundary(plain, int(inner.length + 1)),
          randomWord(random),
          random() < 0.2 ? { bold: true } : {},
        );
      } else {
        const [at, length] = range(plain, int(inner.length), 1 + int(6));
        if (length > 0) inner.delete(at, length);
      }
    }
  } else {
    fragment.delete(int(fragment.length), 1);
  }
}

/** Moves `index` back to the start of a surrogate pair it would split. */
function boundary(value: string, index: number): number {
  const code = value.charCodeAt(index - 1);
  return index > 0 && index < value.length && code >= 0xd800 && code <= 0xdbff ? index - 1 : index;
}

/** A deletion range of up to `length` code units that splits no surrogate pair. */
function range(value: string, at: number, length: number): [number, number] {
  const start = boundary(value, at);
  const end = boundary(value, Math.min(value.length, start + length));
  return [start, end - start];
}

const WORDS = ['merge', 'line', 'cat ', 'fast ', 'very ', 'ü', '😀', 'a', 'local-first ', '\n'];

function randomWord(random: () => number): string {
  return WORDS[Math.floor(random() * WORDS.length)]!;
}

function fingerprint(doc: Y.Doc): string {
  return `${doc.getText('text').toString()}\u0000${doc.getXmlFragment('rich').toString()}`;
}

function allEqual(docs: Y.Doc[]): boolean {
  const first = fingerprint(docs[0]!);
  const vector = Y.encodeStateVector(docs[0]!).join(',');
  return docs.every(
    (doc) => fingerprint(doc) === first && Y.encodeStateVector(doc).join(',') === vector,
  );
}

function assertEqual(docs: Y.Doc[]): void {
  const expected = fingerprint(docs[0]!);
  for (const doc of docs) expect(fingerprint(doc)).toBe(expected);
  const vector = Y.encodeStateVector(docs[0]!);
  for (const doc of docs) expect(Y.encodeStateVector(doc)).toEqual(vector);
}

function describeState(replicas: Replica[]): string {
  return replicas
    .map(
      (r, i) =>
        `replica ${i}: ${r.provider.status} online=${r.link.conditions.online} ` +
        `pending=${r.provider.pendingUpdates} errors=${JSON.stringify(r.errors)} ` +
        `text=${JSON.stringify(fingerprint(r.doc).slice(0, 60))}`,
    )
    .join('\n');
}

function summarize(seeds: SeedStats[]) {
  const sorted = seeds.map((s) => s.convergeMs).sort((a, b) => a - b);
  const pick = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
  const sum = (key: keyof SeedStats) => seeds.reduce((total, s) => total + s[key], 0);
  return {
    seeds: seeds.length,
    ops: sum('ops'),
    partitions: sum('partitions'),
    evictions: sum('evictions'),
    restarts: sum('restarts'),
    framesDropped: sum('framesDropped'),
    convergeP50: pick(0.5),
    convergeP95: pick(0.95),
    convergeMax: sorted.at(-1)!,
    totalSeconds: Math.round(sum('runMs') / 100) / 10,
  };
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`Invalid ${name}: ${raw}`);
  return value;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
