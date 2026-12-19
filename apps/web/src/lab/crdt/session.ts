import { type CrdtItem, type ItemId, WasmTextDoc } from '@mergeline/crdt-wasm';
import {
  type FrameOutcome,
  type LinkFrame,
  type LinkStats,
  MessageType,
  SimulatedLink,
  type SyncStatus,
} from '@mergeline/sync';
import { hash64, type ReplicaState, verdict, type Verdict } from '../convergence';
import { type Packet, PacketLog } from '../packets';
import { prng } from '../random';
import {
  DEFAULT_NETWORK,
  DEFAULT_SCENARIO,
  type NetworkSettings,
  type Scenario,
  type ScriptApi,
  type Slot,
} from '../scenarios';
import {
  Aborted,
  ackTimeoutFor,
  type CableState,
  DEFAULT_CLIENT_IDS,
  letterOf,
  linkConditions,
  SLOTS,
  sleep,
  TYPE_DELAY_MS,
  WORDS,
} from '../session';
import { CrdtSyncClient } from './client';
import { CrdtRelay } from './relay';
import { blocksToText, BULLET, lineOf, offsetAfter, sameId, visibleAt } from './text';
import {
  type CrdtVector,
  decodeUpdate,
  decodeVector,
  DeleteSet,
  deletesNewTo,
  insertsBeyond,
  type UpdateSummary,
} from './wire';

/** Clients added later get ids counting up from here, as in the Yjs lab. */
const FIRST_JOINER_ID = 8000;

/** One simulated client on the Mergeline CRDT: its own WebAssembly document, sync and cable. */
export interface CrdtReplica {
  readonly slot: Slot;
  readonly letter: string;
  readonly name: string;
  /** The CRDT replica id; it breaks ties between concurrent inserts at one place. */
  readonly clientId: number;
  readonly doc: WasmTextDoc;
  readonly client: CrdtSyncClient;
  readonly link: SimulatedLink;
}

export interface VectorEntry {
  readonly label: string;
  readonly clock: number;
}

export interface CrdtReplicaSnapshot {
  readonly replica: CrdtReplica;
  readonly cable: CableState;
  readonly status: SyncStatus;
  readonly pending: number;
  readonly reconnectAt: number | undefined;
  readonly network: NetworkSettings;
  /** Canonical state, compared for convergence; {@link hash} is its short fingerprint. */
  readonly state: string;
  readonly hash: string;
  /** Items held from each replica, with replica letters. */
  readonly vector: readonly VectorEntry[];
  readonly stats: Readonly<LinkStats>;
  readonly text: string;
  /** Every item in document order, tombstones included. */
  readonly items: readonly CrdtItem[];
  /** Update parts waiting for items they depend on. */
  readonly buffered: number;
}

export interface CrdtLabSnapshot {
  readonly scenario: Scenario;
  readonly room: string;
  readonly replicas: readonly CrdtReplicaSnapshot[];
  readonly packets: readonly Packet[];
  readonly verdict: Verdict;
  /** Updates that changed the relay's copy, the starting content included. */
  readonly logSize: number;
  readonly playing: boolean;
  readonly fuzz: { readonly done: number; readonly total: number } | null;
  /** Items of the starting content; later text is attributed to its author. */
  readonly baseline: ReadonlyMap<number, number>;
  /** The relay's copy, for the inspector and the verdict. */
  readonly relay: {
    readonly vector: readonly VectorEntry[];
    readonly items: readonly CrdtItem[];
    /** Canonical state, as for the clients. */
    readonly state: string;
    /** Update parts waiting for items they depend on. */
    readonly buffered: number;
  };
}

interface Entry extends CrdtReplica {
  network: NetworkSettings;
  stopListening: () => void;
}

export interface CrdtLabSessionOptions {
  /** Random source for the links (jitter, loss), backoff and fuzzing. */
  readonly random?: () => number;
  /** Delay before listeners hear about a burst of changes. */
  readonly notifyDelayMs?: number;
}

const idText = (id: ItemId | null): string => (id ? `${id.replica}.${id.seq}` : '-');

/**
 * Canonical state of a CRDT replica: its state vector, then every item in document order with
 * its id, left and right origins, deleted flag and code unit. Equal exactly when two replicas
 * hold the same items, with the same content and origins, in the same order with the same
 * deletions. Buffered update parts are not part of it: a replica that still buffers some is
 * not settled (see {@link crdtVerdict}).
 */
export function canonicalCrdtState(doc: WasmTextDoc, items = doc.items()): string {
  const vector = [...decodeVector(doc.encodeStateVector())]
    .sort(([a], [b]) => a - b)
    .map(([replica, count]) => `${replica}:${count}`)
    .join(',');
  const order = items
    .map(
      (item) =>
        `${idText(item.id)}${item.deleted ? 'x' : ''}<${idText(item.originLeft)}>` +
        `${idText(item.originRight)}=${item.content.charCodeAt(0).toString(16)}`,
    )
    .join(' ');
  return `${vector}|${order}`;
}

/** What the verdict needs to know about one client of the Mergeline lab. */
export interface CrdtVerdictClient {
  readonly letter: string;
  readonly doc: WasmTextDoc;
  /** Whether its network cable is plugged in. */
  readonly connected: boolean;
  /** Whether its sync client has done the handshake and has every local update acknowledged. */
  readonly synced: boolean;
  /** Local updates the relay has not acknowledged. */
  readonly pending: number;
  /** Its {@link canonicalCrdtState}, when already computed. */
  readonly state?: string;
}

/**
 * The convergence verdict of the Mergeline lab. The relay's copy takes part like a client, so
 * clients that agree with each other but not with the relay are not converged. Buffered update
 * parts count as unsettled work on the replica that holds them: converged needs none anywhere,
 * since equal counts can hide different parts.
 */
export function crdtVerdict(
  clients: readonly CrdtVerdictClient[],
  relay: WasmTextDoc | undefined,
  updatesOnWire: number,
): Verdict {
  const replicas: ReplicaState[] = clients.map((client) => {
    const state = client.state ?? canonicalCrdtState(client.doc);
    const buffered = client.doc.pendingCount;
    return {
      letter: client.letter,
      state,
      hash: hash64(state),
      connected: client.connected,
      synced: client.synced && buffered === 0,
      pending: client.pending + buffered,
    };
  });
  if (relay) {
    const state = canonicalCrdtState(relay);
    replicas.push({
      letter: 'Relay',
      state,
      hash: hash64(state),
      connected: true,
      synced: relay.pendingCount === 0,
      pending: relay.pendingCount,
    });
  }
  return verdict(replicas, updatesOnWire);
}

/**
 * Whether a Diff or Update on its way to a client would change its document. The relay forwards
 * only the new part of an update, so an Update always counts; a Diff counts when it inserts an
 * item the client lacks or deletes one the client still shows.
 */
export function diffChangesDoc(doc: WasmTextDoc, update: Uint8Array): boolean {
  let summary: UpdateSummary;
  try {
    summary = decodeUpdate(update);
  } catch {
    // The client cannot apply it either.
    return false;
  }
  return (
    insertsBeyond(summary, decodeVector(doc.encodeStateVector())) ||
    (summary.deletes.length > 0 && deletesNewTo(doc.items(), new DeleteSet(summary.deletes)))
  );
}

/**
 * The lab on the Mergeline CRDT: the same scenarios, simulated links and relay protocol as the
 * Yjs lab, with plain-text documents. Each client has its own WebAssembly document; the relay is
 * an in-page {@link CrdtRelay}. The module must be loaded (see `loadCrdt`) before {@link start}.
 */
export class CrdtLabSession {
  readonly #random: () => number;
  readonly #notifyDelayMs: number;
  readonly #listeners = new Set<() => void>();
  #replicas: Entry[] = [];
  readonly #packets = new PacketLog((slot, message) => {
    const doc = this.#find(slot)?.doc;
    if (!doc) return false;
    return message.type === MessageType.Update || diffChangesDoc(doc, message.update);
  });
  #relay: CrdtRelay | undefined;
  #scenario: Scenario = DEFAULT_SCENARIO;
  #baseline: ReadonlyMap<number, number> = new Map();
  #usedIds = new Set<number>();
  #nextId = FIRST_JOINER_ID;
  #generation = 0;
  #playing = false;
  #fuzz: { done: number; total: number } | null = null;
  #notifyTimer: ReturnType<typeof setTimeout> | undefined;
  #snapshot: CrdtLabSnapshot | undefined;
  #destroyed = false;
  #stopped = true;

  constructor(options: CrdtLabSessionOptions = {}) {
    this.#random = options.random ?? Math.random;
    this.#notifyDelayMs = options.notifyDelayMs ?? 16;
  }

  get replicas(): readonly CrdtReplica[] {
    return this.#replicas;
  }

  get room(): string {
    return this.#scenario.room;
  }

  /** Slot of the client on screen that owns a replica id. */
  slotOf(replicaId: number): Slot | undefined {
    return this.#replicas.find((replica) => replica.clientId === replicaId)?.slot;
  }

  start(): void {
    if (this.#destroyed || !this.#stopped) return;
    this.#stopped = false;
    this.load(this.#scenario);
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#generation++;
    this.#playing = false;
    this.#fuzz = null;
    for (const replica of this.#replicas.splice(0)) this.#dispose(replica);
    this.#packets.clear();
    this.#relay?.close();
    this.#relay = undefined;
    this.#changed();
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.stop();
    this.#destroyed = true;
    clearTimeout(this.#notifyTimer);
    this.#listeners.clear();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  getSnapshot = (): CrdtLabSnapshot => {
    this.#snapshot ??= this.#buildSnapshot();
    return this.#snapshot;
  };

  /** Starts a scenario over: fresh relay, its clients and network, its starting content. */
  load(scenario: Scenario): void {
    if (this.#destroyed) return;
    this.#stopped = false;
    this.#generation++;
    this.#playing = false;
    this.#fuzz = null;
    this.#scenario = scenario;
    for (const replica of this.#replicas.splice(0)) this.#dispose(replica);
    this.#relay?.close();
    this.#packets.clear();
    this.#usedIds.clear();
    this.#nextId = FIRST_JOINER_ID;

    const relay = new CrdtRelay();
    this.#relay = relay;
    relay.onCommit(() => this.#changed());
    const slots = SLOTS.slice(0, scenario.clients);
    const docs = slots.map((slot) => {
      const doc = new WasmTextDoc(DEFAULT_CLIENT_IDS[slot]);
      this.#usedIds.add(doc.replica);
      return { slot, doc };
    });
    const author = docs[0];
    if (author) {
      author.doc.insert(0, blocksToText(scenario.content));
      const seed = author.doc.encodeUpdateSince();
      for (const { doc } of docs.slice(1)) doc.applyUpdate(seed);
      relay.seed(seed);
      this.#baseline = decodeVector(author.doc.encodeStateVector());
    } else {
      this.#baseline = new Map();
    }
    for (const { slot, doc } of docs) {
      this.#replicas.push(
        this.#createReplica(slot, doc, { ...DEFAULT_NETWORK, ...scenario.network[slot] }),
      );
    }
    this.#changed();
  }

  reset(): void {
    this.load(this.#scenario);
  }

  /** Starts the scenario over and plays its script. Resolves when the script has finished. */
  async play(scenario: Scenario = this.#scenario): Promise<void> {
    this.load(scenario);
    const generation = this.#generation;
    this.#playing = true;
    this.#changed();
    try {
      await scenario.script(this.#scriptApi(generation));
    } catch {
      if (generation === this.#generation) this.healAll();
    } finally {
      if (generation === this.#generation) {
        this.#playing = false;
        this.#changed();
      }
    }
  }

  setClientCount(count: number): void {
    if (this.#playing || this.#fuzz) return;
    const target = Math.min(Math.max(count, 2), SLOTS.length);
    while (this.#replicas.length > target) {
      const replica = this.#replicas.pop();
      if (replica) this.#dispose(replica);
    }
    while (this.#replicas.length < target) {
      const slot = SLOTS[this.#replicas.length] as Slot;
      const doc = new WasmTextDoc(this.#freshId());
      this.#replicas.push(
        this.#createReplica(slot, doc, { ...DEFAULT_NETWORK, ...this.#scenario.network[slot] }),
      );
    }
    this.#changed();
  }

  setConnected(slot: Slot, connected: boolean): void {
    const replica = this.#find(slot);
    if (!replica) return;
    replica.link.setOnline(connected);
    this.#changed();
  }

  setNetwork(slot: Slot, network: Partial<NetworkSettings>): void {
    const replica = this.#find(slot);
    if (!replica) return;
    replica.network = { ...replica.network, ...network };
    replica.link.set(linkConditions(replica.network));
    this.#changed();
  }

  healAll(): void {
    for (const replica of this.#replicas) replica.link.setOnline(true);
    this.#changed();
  }

  /** Replaces `removed` units at `at` with `inserted` in a client's document, as typing does. */
  edit(slot: Slot, at: number, removed: number, inserted: string): void {
    const replica = this.#find(slot);
    if (!replica) return;
    if (removed > 0) replica.doc.delete(at, removed);
    if (inserted !== '') replica.doc.insert(at, inserted);
  }

  /** Random edits, deletions and cable cuts, then every cable plugged back in. */
  async fuzz(steps = 100, seed = Math.floor(this.#random() * 2 ** 31)): Promise<void> {
    if (this.#fuzz) return;
    const generation = this.#generation;
    const random = prng(seed);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
    this.#fuzz = { done: 0, total: steps };
    this.#changed();
    try {
      for (let step = 0; step < steps; step++) {
        if (generation !== this.#generation) return;
        const replica = pick(this.#replicas);
        const length = replica.doc.length;
        const roll = random();
        if (roll < 0.55) {
          replica.doc.insert(Math.floor(random() * (length + 1)), `${pick(WORDS)} `);
        } else if (roll < 0.8) {
          if (length > 0) {
            const at = Math.floor(random() * length);
            replica.doc.delete(at, Math.min(1 + Math.floor(random() * 4), length - at));
          }
        } else if (roll < 0.9) {
          replica.link.setOnline(!replica.link.conditions.online);
        }
        this.#fuzz = { done: step + 1, total: steps };
        this.#changed();
        await sleep(20);
      }
      if (generation === this.#generation) this.healAll();
    } finally {
      if (generation === this.#generation) {
        this.#fuzz = null;
        this.#changed();
      }
    }
  }

  #freshId(): number {
    while (this.#usedIds.has(this.#nextId)) this.#nextId++;
    const id = this.#nextId++;
    this.#usedIds.add(id);
    return id;
  }

  #find(slot: Slot): Entry | undefined {
    return this.#replicas.find((replica) => replica.slot === slot);
  }

  #createReplica(slot: Slot, doc: WasmTextDoc, network: NetworkSettings): Entry {
    const relay = this.#relay;
    const letter = letterOf(slot);
    const link = new SimulatedLink({
      accept: (socket) => {
        if (!relay) throw new Error('No relay');
        return relay.accept(socket, `client-${letter}`);
      },
      random: this.#random,
      ...linkConditions(network),
      onFrame: (frame) => this.#onFrame(slot, frame),
      onFrameSettled: (id, outcome) => this.#onFrameSettled(slot, id, outcome),
    });
    const client = new CrdtSyncClient(doc, {
      room: this.room,
      transport: link.transport,
      backoff: { baseMs: 300, maxMs: 2500, random: this.#random },
      ackTimeoutMs: () => ackTimeoutFor(this.#find(slot)?.network ?? network),
      resyncIntervalMs: 1500,
    });
    const onChange = () => this.#changed();
    const stopClient = client.onChange(onChange);
    const stopDoc = doc.onUpdate(onChange);
    return {
      slot,
      letter,
      name: `Client ${letter}`,
      clientId: doc.replica,
      doc,
      client,
      link,
      network,
      stopListening: () => {
        stopClient();
        stopDoc();
      },
    };
  }

  #dispose(replica: Entry): void {
    replica.stopListening();
    this.#packets.forget(replica.slot);
    replica.client.destroy();
    replica.doc.destroy();
  }

  #onFrame(slot: Slot, frame: LinkFrame): void {
    const connection = this.#find(slot)?.link.stats.connections ?? 0;
    this.#packets.frame(slot, this.#generation, frame, connection);
    this.#changed();
  }

  #onFrameSettled(slot: Slot, id: number, outcome: FrameOutcome): void {
    if (this.#packets.settled(slot, this.#generation, id, outcome)) this.#changed();
  }

  #scriptApi(generation: number): ScriptApi {
    let failed = false;
    const guard = () => {
      if (failed || generation !== this.#generation) throw new Aborted();
    };
    const step = async <T>(run: () => Promise<T> | T): Promise<T> => {
      try {
        return await run();
      } catch (error) {
        failed = true;
        throw error;
      }
    };
    const replica = (slot: Slot): Entry => {
      guard();
      const found = this.#find(slot);
      if (!found) throw new Aborted();
      return found;
    };
    /** Types after the item left of `offset`, each character after the one typed before it. */
    const typeAt = async (slot: Slot, offset: number, text: string) => {
      let anchor: ItemId | null =
        offset === 0 ? null : (visibleAt(replica(slot).doc.items(), offset - 1)?.id ?? null);
      for (const char of text) {
        const { doc } = replica(slot);
        const at = offsetAfter(doc.items(), anchor);
        if (at === undefined) return;
        doc.insert(at, char);
        anchor = visibleAt(doc.items(), at)?.id ?? anchor;
        await sleep(TYPE_DELAY_MS);
      }
    };
    const find = (slot: Slot, needle: string): number => {
      const at = replica(slot).doc.text().indexOf(needle);
      if (at < 0) throw new Error(`Text not found: ${needle}`);
      return at;
    };
    return {
      wait: async (ms) => {
        guard();
        await sleep(ms);
        guard();
      },
      cut: (slot) => this.setConnected(replica(slot).slot, false),
      plug: (slot) => this.setConnected(replica(slot).slot, true),
      type: (slot, needle, edge, text) =>
        typeAt(slot, find(slot, needle) + (edge === 'end' ? needle.length : 0), text),
      erase: async (slot, needle) => {
        const start = find(slot, needle);
        const items = replica(slot).doc.items();
        const ids: ItemId[] = [];
        for (let offset = start; offset < start + needle.length; offset++) {
          const item = visibleAt(items, offset);
          if (item) ids.push(item.id);
        }
        for (const id of ids.reverse()) {
          const { doc } = replica(slot);
          const current = doc.items();
          const item = current.find((candidate) => sameId(candidate.id, id));
          const after = offsetAfter(current, id);
          if (item && !item.deleted && after !== undefined) doc.delete(after - 1, 1);
          await sleep(TYPE_DELAY_MS);
        }
      },
      deleteBlock: (slot, needle) => {
        const { doc } = replica(slot);
        const line = lineOf(doc.text(), needle);
        doc.delete(line.start, line.length);
      },
      addListItem: async (slot, needle, text) => {
        const { doc } = replica(slot);
        const current = doc.text();
        const at = find(slot, needle);
        const newline = current.indexOf('\n', at);
        const end = newline < 0 ? current.length : newline;
        doc.insert(end, `\n${BULLET}`);
        await typeAt(slot, end + 1 + BULLET.length, text);
      },
      together: async (...steps) => {
        const results = await Promise.allSettled(steps.map((running) => step(() => running)));
        const failure = results.find((result) => result.status === 'rejected');
        if (failure) throw failure.reason;
      },
    };
  }

  #changed(): void {
    this.#snapshot = undefined;
    if (this.#notifyTimer !== undefined || this.#destroyed) return;
    this.#notifyTimer = setTimeout(() => {
      this.#notifyTimer = undefined;
      for (const listener of [...this.#listeners]) listener();
    }, this.#notifyDelayMs);
  }

  #vectorEntries(vector: CrdtVector): VectorEntry[] {
    const labels = new Map(this.#replicas.map((replica) => [replica.clientId, replica.letter]));
    return [
      ...this.#replicas.map((other) => ({
        label: other.letter,
        clock: vector.get(other.clientId) ?? 0,
      })),
      ...[...vector]
        .filter(([replica]) => !labels.has(replica))
        .sort(([a], [b]) => a - b)
        .map(([replica, clock]) => ({ label: String(replica), clock })),
    ];
  }

  #buildSnapshot(): CrdtLabSnapshot {
    const replicas = this.#replicas.map((replica): CrdtReplicaSnapshot => {
      const { client, link, doc } = replica;
      const status = client.status;
      const online = link.conditions.online;
      const cable: CableState = !online
        ? 'offline'
        : status === 'online' || status === 'syncing' || status === 'synced'
          ? 'online'
          : 'reconnecting';
      const items = doc.items();
      const state = canonicalCrdtState(doc, items);
      return {
        replica,
        cable,
        status,
        pending: client.pendingUpdates,
        reconnectAt: online ? client.reconnectAt : undefined,
        network: replica.network,
        state,
        hash: hash64(state),
        vector: this.#vectorEntries(decodeVector(doc.encodeStateVector())),
        stats: { ...link.stats },
        text: doc.text(),
        items,
        buffered: doc.pendingCount,
      };
    });
    const relay = this.#relay;
    return {
      scenario: this.#scenario,
      room: this.room,
      replicas,
      packets: this.#packets.list(),
      verdict: crdtVerdict(
        replicas.map((replica) => ({
          letter: replica.replica.letter,
          doc: replica.replica.doc,
          state: replica.state,
          connected: replica.cable !== 'offline',
          synced: replica.status === 'synced',
          pending: replica.pending,
        })),
        relay?.doc,
        this.#packets.onWire(),
      ),
      logSize: relay?.logSize ?? 0,
      playing: this.#playing,
      fuzz: this.#fuzz,
      baseline: this.#baseline,
      relay: {
        vector: relay ? this.#vectorEntries(decodeVector(relay.doc.encodeStateVector())) : [],
        items: relay ? relay.doc.items() : [],
        state: relay ? canonicalCrdtState(relay.doc) : '',
        buffered: relay ? relay.doc.pendingCount : 0,
      },
    };
  }
}
