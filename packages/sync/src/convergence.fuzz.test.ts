/// <reference types="node" />
import { writeFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { DocumentCipher } from './e2e.js';
import { SimulatedLink } from './memory-transport.js';
import { SyncProvider } from './provider.js';
import { MemoryUpdateLog, RoomHost, type RoomHostOptions } from './server.js';
import { divergence, docState, prng, type DocState } from './test-utils.js';

/**
 * Convergence fuzzing of the whole sync stack: N replicas, each a SyncProvider on its own
 * SimulatedLink to one RoomHost backed by a MemoryUpdateLog. A seed drives random text and
 * rich-text edits, partitions (cut and heal), latency, jitter, packet loss, room eviction with
 * compaction, and relay restarts. After every link is healed all replicas must hold the same
 * state (state vector, delete set and content, with nothing pending); they edit once more and
 * must converge again; a late joiner served by the relay and a document replayed from the
 * relay's storage must match the converged state.
 *
 * Everything runs on a simulated clock and every random choice (edits, network, Yjs client ids,
 * reconnect jitter) comes from the seed, so a failing seed replays exactly. Times in the summary
 * are simulated milliseconds, except the total, which is wall time.
 *
 * The same seeds also run against end-to-end encrypted rooms (FUZZ_SEALED_SEEDS of them,
 * default 8): the relay then stores ciphertext only and clients compact the log themselves.
 * WebCrypto finishes outside the simulated clock and nonces are random, so those runs are not
 * bit-for-bit replayable, but they must converge all the same.
 *
 * FUZZ_SEEDS (default 24), FUZZ_SEED_START (default 1) and FUZZ_ROUNDS (default 14) size the
 * run; FUZZ_STATS_FILE writes the per-seed statistics as JSON.
 */

const SEEDS = envInt('FUZZ_SEEDS', 24);
const SEED_START = envInt('FUZZ_SEED_START', 1);
const ROUNDS = envInt('FUZZ_ROUNDS', 14);
const SEALED_SEEDS = envInt('FUZZ_SEALED_SEEDS', 8);
/** Simulated time the replicas get to converge after the heal, shared by every later wait. */
const CONVERGE_BUDGET_MS = 30_000;
/** Wall-clock budget of one seed before teardown; the test timeout leaves room for cleanup. */
const SEED_WALL_BUDGET_MS = 40_000;
const TEST_TIMEOUT_MS = 60_000;
/** Simulated time advanced per polling step. */
const STEP_MS = 5;
const DOC = 'fuzz';

interface SeedStats {
  seed: number;
  replicas: number;
  ops: number;
  partitions: number;
  evictions: number;
  compactions: number;
  restarts: number;
  dropRate: number;
  framesDropped: number;
  storedUpdates: number;
  /** Simulated ms from the heal until every replica held the same state. */
  convergeMs: number;
  /** Simulated ms the whole seed took. */
  simulatedMs: number;
  /** Wall-clock ms the seed took. */
  runMs: number;
  /** The converged document, for the replay check. */
  final: DocState;
}

const stats: SeedStats[] = [];
let suiteStarted = 0;

describe('convergence fuzz', () => {
  beforeAll(() => {
    suiteStarted = performance.now();
  });
  beforeEach(() => {
    // Timers and Date only: microtasks run as usual and performance.now() stays wall time.
    vi.useFakeTimers({
      now: 1_700_000_000_000,
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  afterAll(() => {
    if (stats.length === 0) return;
    const summary = summarize(stats, performance.now() - suiteStarted);
    process.stdout.write(
      [
        `convergence fuzz: ${summary.seeds} seeds (${SEED_START}..${SEED_START + SEEDS - 1}), ` +
          `${summary.ops} ops, ${summary.partitions} partitions, ${summary.evictions} evictions ` +
          `(${summary.compactions} compactions), ${summary.restarts} relay restarts, ` +
          `${summary.framesDropped} frames dropped`,
        `simulated time to converge after heal: p50 ${summary.convergeP50} ms, ` +
          `p95 ${summary.convergeP95} ms, max ${summary.convergeMax} ms; ` +
          `wall time ${summary.wallSeconds} s`,
      ].join('\n') + '\n',
    );
    const file = process.env.FUZZ_STATS_FILE;
    if (file) writeFileSync(file, JSON.stringify({ summary, seeds: stats }, null, 2));
  });

  it(`seed ${SEED_START} replays identically`, { timeout: 2 * TEST_TIMEOUT_MS }, async () => {
    const first = await runSeed(SEED_START);
    const second = await runSeed(SEED_START);
    const comparable = ({ runMs: _first, ...rest }: SeedStats) => rest;
    expect(comparable(second)).toEqual(comparable(first));
  });

  for (let seed = SEED_START; seed < SEED_START + SEEDS; seed++) {
    it(`seed ${seed} converges`, { timeout: TEST_TIMEOUT_MS }, async () => {
      stats.push(await runSeed(seed));
    });
  }

  for (let seed = SEED_START; seed < SEED_START + SEALED_SEEDS; seed++) {
    it(`seed ${seed} converges end-to-end encrypted`, { timeout: TEST_TIMEOUT_MS }, async () => {
      await runSeed(seed, await DocumentCipher.create(DOC, sealedSecret(seed)));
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

/** What the fuzz compares: the plain text with its formatting and the rich-text fragment. */
function content(doc: Y.Doc): string {
  return `${JSON.stringify(doc.getText('text').toDelta())}\u0000${doc.getXmlFragment('rich').toString()}`;
}

/** Fails when the seed ran out of wall-clock time, so a hang still leaves time to clean up. */
class WallDeadline {
  readonly #until = performance.now() + SEED_WALL_BUDGET_MS;
  check(what: string): void {
    if (performance.now() > this.#until) {
      throw new Error(`wall-clock budget exhausted waiting for ${what}`);
    }
  }
}

/** Advances the simulated clock until `condition` holds or `until` (simulated ms) has passed. */
async function advanceUntil(
  condition: () => boolean,
  until: number,
  what: string,
  wall: WallDeadline,
): Promise<void> {
  while (!condition()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    wall.check(what);
    await vi.advanceTimersByTimeAsync(STEP_MS);
    // WebCrypto settles on the real event loop (encrypted runs); setImmediate is not faked.
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Advances the simulated clock until `promise` settles. */
async function settle<T>(promise: Promise<T>, what: string, wall: WallDeadline): Promise<T> {
  let done = false;
  const settled = promise.finally(() => (done = true));
  settled.catch(() => undefined);
  await advanceUntil(() => done, Date.now() + 10_000, what, wall);
  return settled;
}

async function runSeed(seed: number, cipher?: DocumentCipher): Promise<SeedStats> {
  const started = performance.now();
  const simulatedStart = Date.now();
  const wall = new WallDeadline();
  const random = prng(seed);
  const int = (n: number) => Math.floor(random() * n);
  const chance = (p: number) => random() < p;
  // Separate streams, so adding a replica does not shift the edits and network of the others.
  const nextClientId = uniqueIds(prng(seed ^ 0x2545f491));

  const log = new MemoryUpdateLog();
  const hostWarnings: string[] = [];
  const result: SeedStats = {
    seed,
    replicas: 2 + int(3),
    ops: 0,
    partitions: 0,
    evictions: 0,
    compactions: 0,
    restarts: 0,
    dropRate: chance(0.5) ? 0.02 + random() * 0.08 : 0,
    framesDropped: 0,
    storedUpdates: 0,
    convergeMs: 0,
    simulatedMs: 0,
    runMs: 0,
    final: { stateVector: '', deleteSet: '', content: '' },
  };
  const hostOptions: RoomHostOptions = {
    log,
    idleRoomMs: 5 + int(20),
    compactAfterUpdates: 1 + int(12),
    helloTimeoutMs: 2_000,
    logger: (level, msg, fields) => {
      if (level === 'warn') hostWarnings.push(`${msg} ${JSON.stringify(fields)}`.slice(0, 200));
    },
    observer: {
      compaction: ({ ok }) => {
        if (ok) result.compactions++;
      },
    },
  };
  let host = new RoomHost(hostOptions);
  const replicas: Replica[] = [];
  let failure: unknown;

  const join = (index: number, linkSeed: number): Replica => {
    const doc = new Y.Doc();
    doc.clientID = nextClientId();
    const link = new SimulatedLink({
      accept: (socket) => host.accept(DOC, socket, `replica-${index}`),
      random: prng(linkSeed),
      latencyMs: int(12),
      jitterMs: int(8),
      dropRate: result.dropRate,
    });
    const provider = new SyncProvider(doc, DOC, link.transport, {
      backoff: { baseMs: 5, maxMs: 60, random: prng(linkSeed ^ 0x5bd1e995) },
      ackTimeoutMs: 400,
      resyncIntervalMs: 300,
      writerId: `replica-${index}`,
      ...(cipher
        ? { encryption: cipher, compactAfterUpdates: hostOptions.compactAfterUpdates }
        : {}),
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
        // Everyone drops off: the room empties, is evicted (and compacted when due), then
        // rehydrated. A room that was not resident cannot be evicted.
        const resident = host.roomCount > 0;
        for (const replica of replicas) replica.link.setOnline(false);
        result.partitions++;
        await advanceUntil(() => host.roomCount === 0, Date.now() + 5_000, 'eviction', wall);
        if (resident) result.evictions++;
        for (const replica of replicas) {
          if (chance(0.7)) replica.link.setOnline(true);
        }
      } else if (action < 0.5) {
        // Relay restart: an outage while the old host shuts down, then a fresh host on the same
        // storage. The links stay cut until the old host has finished, so one log never has two
        // owners.
        const online = replicas.map((replica) => replica.link.conditions.online);
        for (const replica of replicas) replica.link.setOnline(false);
        await settle(host.close(), 'relay shutdown', wall);
        host = new RoomHost(hostOptions);
        result.restarts++;
        replicas.forEach((replica, i) => replica.link.setOnline(online[i]!));
      } else if (action < 0.6) {
        // Change the network weather on one link.
        replicas[int(replicas.length)]!.link.set({ latencyMs: int(25), jitterMs: int(15) });
      }

      await vi.advanceTimersByTimeAsync(int(30));
    }

    // Heal: every cable back in, no more loss. One simulated budget covers every wait from here.
    for (const replica of replicas) {
      replica.link.set({ dropRate: 0 });
      replica.link.setOnline(true);
    }
    const healedAt = Date.now();
    const deadline = healedAt + CONVERGE_BUDGET_MS;
    const converged = (docs: Replica[]) =>
      docs.every((r) => r.provider.synced && r.provider.pendingUpdates === 0) &&
      divergence(
        docs.map((r) => r.doc),
        content,
      ) === undefined;
    await advanceUntil(() => converged(replicas), deadline, `convergence of seed ${seed}`, wall);
    result.convergeMs = Date.now() - healedAt;

    // Equal-looking replicas could still disagree in ways only a later edit reveals: edit again
    // on every replica and converge once more.
    for (const replica of replicas) {
      for (let i = 1 + int(3); i > 0; i--) {
        randomEdit(replica.doc, random);
        result.ops++;
      }
    }
    await advanceUntil(() => converged(replicas), deadline, 'convergence after more edits', wall);

    // A late joiner is served from the relay alone (memory or, after eviction, storage).
    const late = join(result.replicas, seed * 1_000 + 999);
    replicas.push(late);
    await advanceUntil(() => converged(replicas), deadline, `late joiner of seed ${seed}`, wall);
    result.final = docState(replicas[0]!.doc, content);
  } catch (error) {
    failure = error;
  } finally {
    result.framesDropped = replicas.reduce((sum, r) => sum + r.link.stats.dropped, 0);
    const teardown = Promise.all(replicas.map((r) => r.provider.destroyAsync())).then(async () => {
      for (const replica of replicas) replica.doc.destroy();
      await host.close();
    });
    await settle(teardown, 'teardown', new WallDeadline());
    result.storedUpdates = log.size(DOC);
  }
  if (failure !== undefined) {
    const warnings = hostWarnings.slice(-3).join('\n');
    throw new Error(
      `seed ${seed} failed: ${String(failure)}\n${describeState(replicas)}\n${warnings}`,
      { cause: failure },
    );
  }

  // After the final eviction the log replays to exactly the converged document.
  const restored = new Y.Doc();
  const snapshot = await log.latestSnapshot(DOC);
  const epoch = (await log.roomKey(DOC))?.epoch ?? 0;
  if (snapshot) {
    Y.applyUpdate(
      restored,
      cipher ? await cipher.openSnapshot(epoch, snapshot.uptoSeq, snapshot.bytes) : snapshot.bytes,
    );
  }
  const { updates } = await log.readUpdates(DOC, snapshot?.uptoSeq ?? 0, { limit: 1e9 });
  for (const { bytes } of updates) {
    Y.applyUpdate(restored, cipher ? (await cipher.openUpdate(epoch, bytes)).update : bytes);
  }
  const replayed = divergence([restored], content, result.final);
  restored.destroy();
  expect(replayed, `replay of seed ${seed}`).toBeUndefined();

  result.simulatedMs = Date.now() - simulatedStart;
  result.runMs = Math.round(performance.now() - started);
  return result;
}

/** A document secret derived from the seed, so a failing encrypted seed is easy to name. */
function sealedSecret(seed: number): Uint8Array {
  const random = prng(seed ^ 0x6a09e667);
  return Uint8Array.from({ length: 32 }, () => Math.floor(random() * 256));
}

/** Distinct non-zero 32-bit Yjs client ids drawn from `random`. */
function uniqueIds(random: () => number): () => number {
  const used = new Set<number>();
  return () => {
    for (;;) {
      const id = Math.floor(random() * 0xffffffff) + 1;
      if (!used.has(id)) {
        used.add(id);
        return id;
      }
    }
  };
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

function describeState(replicas: Replica[]): string {
  return replicas
    .map(
      (r, i) =>
        `replica ${i}: ${r.provider.status} online=${r.link.conditions.online} ` +
        `pending=${r.provider.pendingUpdates} errors=${JSON.stringify(r.errors)} ` +
        `text=${JSON.stringify(content(r.doc).slice(0, 60))}`,
    )
    .join('\n');
}

function summarize(seeds: SeedStats[], wallMs: number) {
  const sorted = seeds.map((s) => s.convergeMs).sort((a, b) => a - b);
  const pick = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
  const sum = (
    key: 'ops' | 'partitions' | 'evictions' | 'compactions' | 'restarts' | 'framesDropped',
  ) => seeds.reduce((total, s) => total + s[key], 0);
  return {
    seeds: seeds.length,
    ops: sum('ops'),
    partitions: sum('partitions'),
    evictions: sum('evictions'),
    compactions: sum('compactions'),
    restarts: sum('restarts'),
    framesDropped: sum('framesDropped'),
    convergeP50: pick(0.5),
    convergeP95: pick(0.95),
    convergeMax: sorted.at(-1)!,
    wallSeconds: Math.round(wallMs / 100) / 10,
  };
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`Invalid ${name}: ${raw}`);
  return value;
}
