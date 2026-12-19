import { presenceUser } from '@mergeline/editor';
import {
  decodeMessage,
  type FrameOutcome,
  isEmptyUpdate,
  type LinkFrame,
  type LinkStats,
  MessageType,
  SimulatedLink,
  SyncProvider,
  type SyncStatus,
} from '@mergeline/sync';
import { type MemoryUpdateLog, RoomHost } from '@mergeline/sync/server';
import * as Y from 'yjs';
import {
  addListItemAfter,
  deleteBlock,
  locate,
  textNodes,
  writeBlocks,
  type TextSpot,
} from './content';
import { canonicalState, stateHash, verdict, type Verdict } from './convergence';
import { InspectorRecorder } from './inspector/recorder';
import { HistoryRecorder } from '../timeline/history';
import { prng } from './random';
import {
  DEFAULT_NETWORK,
  DEFAULT_SCENARIO,
  type NetworkSettings,
  type Scenario,
  type ScriptApi,
  type Slot,
} from './scenarios';

export const SLOTS: readonly Slot[] = ['a', 'b', 'c', 'd'];

/** Small, fixed client ids keep the tie-break rule readable (`1873 < 4120 → A goes left`). */
const DEFAULT_CLIENT_IDS: Record<Slot, number> = { a: 1873, b: 4120, c: 5096, d: 7731 };
/** Clients added later get ids counting up from here. */
const FIRST_JOINER_ID = 8000;

/** Keystroke interval of scripted typing. */
const TYPE_DELAY_MS = 55;
/** Packets kept for the relay lane. */
const PACKET_HISTORY = 40;

export type CableState = 'online' | 'offline' | 'reconnecting';

/** One simulated client: its own document, provider and network cable. */
export interface Replica {
  readonly slot: Slot;
  readonly letter: string;
  readonly name: string;
  readonly clientId: number;
  readonly doc: Y.Doc;
  readonly provider: SyncProvider;
  readonly link: SimulatedLink;
}

export type PacketKind = 'Hello' | 'Diff' | 'Update' | 'Ack' | 'Awareness' | 'Error' | 'Chunk';

/** A frame on one client's link, as shown in the relay lane. */
export interface Packet {
  readonly key: string;
  readonly slot: Slot;
  readonly direction: LinkFrame['direction'];
  readonly kind: PacketKind;
  readonly bytes: number;
  /** Update ref (client → relay) or acknowledged ref (Ack). */
  readonly ref: number | undefined;
  /** Whether it carries document changes (an Update, or a Diff that is not empty). */
  readonly carriesUpdate: boolean;
  readonly sentAt: number;
  readonly arriveAt: number;
  readonly outcome: FrameOutcome | undefined;
  /** For client updates: time from sending to the relay's acknowledgement arriving. */
  readonly ackedAfterMs: number | undefined;
  /**
   * Worth listing in the relay lane: document changes, and the handshake that opens a
   * connection. Periodic re-handshakes, acknowledgements and presence are left out.
   */
  readonly notable: boolean;
}

export interface ReplicaSnapshot {
  readonly replica: Replica;
  readonly cable: CableState;
  readonly status: SyncStatus;
  readonly pending: number;
  readonly reconnectAt: number | undefined;
  readonly network: NetworkSettings;
  /** Canonical state, compared for convergence; {@link hash} is its short fingerprint. */
  readonly state: string;
  readonly hash: string;
  /** State vector with replica letters, e.g. `A:34 · B:0`. */
  readonly vector: readonly { readonly label: string; readonly clock: number }[];
  readonly stats: Readonly<LinkStats>;
}

export interface LabSnapshot {
  readonly scenario: Scenario;
  readonly room: string;
  readonly replicas: readonly ReplicaSnapshot[];
  readonly packets: readonly Packet[];
  readonly verdict: Verdict;
  /** Updates stored by the relay for this room. */
  readonly logSize: number;
  readonly playing: boolean;
  readonly fuzz: { readonly done: number; readonly total: number } | null;
  /** State vector after the scenario's starting content; later text is attributed. */
  readonly baseline: ReadonlyMap<number, number>;
}

interface ReplicaEntry extends Replica {
  network: NetworkSettings;
  stopListening: () => void;
}

type MutablePacket = { -readonly [K in keyof Packet]: Packet[K] };

class Aborted extends Error {}

const letterOf = (slot: Slot) => slot.toUpperCase();

/** The Yjs update a Diff or Update frame carries. */
function updateOf(frame: Uint8Array): Uint8Array | undefined {
  try {
    const message = decodeMessage(frame);
    return message.type === MessageType.Diff || message.type === MessageType.Update
      ? message.update
      : undefined;
  } catch {
    return undefined;
  }
}

/** Whether applying `update` would add insertions or deletions that `doc` does not have yet. */
export function changesDocument(doc: Y.Doc, update: Uint8Array): boolean {
  const known = Y.decodeStateVector(Y.encodeStateVector(doc));
  const { to } = Y.parseUpdateMeta(update);
  for (const [client, clock] of to) {
    if (clock > (known.get(client) ?? 0)) return true;
  }
  const deleted = Y.createDeleteSetFromStructStore(doc.store);
  for (const [client, ranges] of Y.decodeUpdate(update).ds.clients) {
    const have = known.get(client) ?? 0;
    for (const { clock, len } of ranges) {
      for (let at = clock; at < clock + len; at++) {
        // Deletions of items this replica has never seen arrive with those items.
        if (at < have && !Y.isDeleted(deleted, Y.createID(client, at))) return true;
      }
    }
  }
  return false;
}

function describeFrame(frame: Uint8Array): {
  kind: PacketKind;
  ref: number | undefined;
  carriesUpdate: boolean;
} {
  try {
    const message = decodeMessage(frame);
    switch (message.type) {
      case MessageType.Hello:
        return { kind: 'Hello', ref: undefined, carriesUpdate: false };
      case MessageType.Diff:
        return { kind: 'Diff', ref: undefined, carriesUpdate: !isEmptyUpdate(message.update) };
      case MessageType.Update:
        return { kind: 'Update', ref: message.ref, carriesUpdate: true };
      case MessageType.Ack:
        return { kind: 'Ack', ref: message.ref, carriesUpdate: false };
      case MessageType.Awareness:
        return { kind: 'Awareness', ref: undefined, carriesUpdate: false };
      case MessageType.Error:
        return { kind: 'Error', ref: undefined, carriesUpdate: false };
      case MessageType.Chunk:
        return { kind: 'Chunk', ref: undefined, carriesUpdate: true };
    }
  } catch {
    // Not a frame of this protocol; shown as raw bytes.
  }
  return { kind: 'Chunk', ref: undefined, carriesUpdate: false };
}

export interface LabSessionOptions {
  /** Random source for the links (jitter, loss) and fuzzing; seed it for reproducible runs. */
  readonly random?: () => number;
  /** Delay before listeners hear about a burst of changes. */
  readonly notifyDelayMs?: number;
}

/**
 * Two to four simulated clients editing one document through an in-page relay. Every client has
 * its own Yjs document, sync provider and network link; nothing is stored outside this object.
 */
export class LabSession {
  /** What the inspector reads: per-party operation logs and the relay's committed state. */
  readonly inspector = new InspectorRecorder();
  /** What the timeline replays: every client's own updates, with time, cable cuts and delivery. */
  readonly history = new HistoryRecorder();
  readonly #random: () => number;
  readonly #notifyDelayMs: number;
  readonly #listeners = new Set<() => void>();
  #replicas: ReplicaEntry[] = [];
  #packets: MutablePacket[] = [];
  #log: MemoryUpdateLog = this.inspector.createRelayLog();
  #host: RoomHost;
  #scenario: Scenario = DEFAULT_SCENARIO;
  #baseline: ReadonlyMap<number, number> = new Map();
  #usedIds = new Set<number>();
  #nextId = FIRST_JOINER_ID;
  /** Connection number on which each client's handshake was last listed. */
  #opened = new Map<string, number>();
  #generation = 0;
  #playing = false;
  #fuzz: { done: number; total: number } | null = null;
  #notifyTimer: ReturnType<typeof setTimeout> | undefined;
  #snapshot: LabSnapshot | undefined;
  #destroyed = false;
  /** Nothing runs until {@link start}: constructing a session has no side effects. */
  #stopped = true;

  constructor(options: LabSessionOptions = {}) {
    this.#random = options.random ?? Math.random;
    this.#notifyDelayMs = options.notifyDelayMs ?? 16;
    this.#host = this.#createHost();
  }

  get replicas(): readonly Replica[] {
    return this.#replicas;
  }

  get room(): string {
    return this.#scenario.room;
  }

  /** State vector after the scenario's starting content; later text is attributed. */
  get baseline(): ReadonlyMap<number, number> {
    return this.#baseline;
  }

  /** Slot of the client on screen that owns a Yjs client id. */
  slotOf(clientId: number): Slot | undefined {
    return this.#replicas.find((replica) => replica.clientId === clientId)?.slot;
  }

  /** Brings the lab back after {@link stop}, with the scenario's starting state. */
  start(): void {
    if (this.#destroyed || !this.#stopped) return;
    this.#stopped = false;
    this.load(this.#scenario);
  }

  /** Disconnects and drops every client and the relay; {@link start} sets them up again. */
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#generation++;
    this.#playing = false;
    this.#fuzz = null;
    for (const replica of this.#replicas.splice(0)) this.#dispose(replica);
    this.#packets = [];
    void this.#host.close();
    this.#changed();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  getSnapshot = (): LabSnapshot => {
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
    void this.#host.close();
    this.inspector.reset(scenario.room);
    this.#log = this.inspector.createRelayLog();
    this.#host = this.#createHost();
    this.#packets = [];
    this.#opened.clear();
    this.#usedIds.clear();
    this.#nextId = FIRST_JOINER_ID;

    const docs = SLOTS.slice(0, scenario.clients).map((slot) => {
      const doc = labDoc();
      doc.clientID = DEFAULT_CLIENT_IDS[slot];
      this.#usedIds.add(doc.clientID);
      return { slot, doc };
    });
    const author = docs[0];
    let seed: Uint8Array | undefined;
    if (author) {
      writeBlocks(author.doc, scenario.content);
      seed = Y.encodeStateAsUpdate(author.doc);
      for (const { doc } of docs.slice(1)) Y.applyUpdate(doc, seed);
      void this.#log.appendUpdate(this.room, seed);
      this.#baseline = Y.decodeStateVector(Y.encodeStateVector(author.doc));
    }
    this.history.reset({
      title: scenario.label,
      room: scenario.room,
      base: seed,
      relay: {
        doc: this.inspector.relayDoc,
        // The inspector names relay connections after the client's letter.
        subscribe: (listener) =>
          this.inspector.onRelayCommit((update, peerId) =>
            listener(update, this.#clientOfPeer(peerId)),
          ),
      },
    });
    for (const { slot, doc } of docs) {
      this.#replicas.push(
        this.#createReplica(
          slot,
          doc,
          { ...DEFAULT_NETWORK, ...scenario.network[slot] },
          seed && { update: seed, local: doc === author?.doc },
        ),
      );
    }
    this.#changed();
  }

  /** Starts the current scenario over without playing its script. */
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
      // The script lost its footing (text it wanted to edit was changed by hand) or was
      // cancelled. Every step has stopped by now; if the lab was not reset meanwhile, leave it
      // in a state that can converge.
      if (generation === this.#generation) this.healAll();
    } finally {
      if (generation === this.#generation) {
        this.#playing = false;
        this.#changed();
      }
    }
  }

  /** Adds or removes clients; new ones join late and catch up from the relay. */
  setClientCount(count: number): void {
    // Scripts and the fuzzer address clients by slot; the line-up is fixed while they run.
    if (this.#playing || this.#fuzz) return;
    const target = Math.min(Math.max(count, 2), SLOTS.length);
    while (this.#replicas.length > target) {
      const replica = this.#replicas.pop();
      if (replica) this.#dispose(replica);
    }
    while (this.#replicas.length < target) {
      const slot = SLOTS[this.#replicas.length] as Slot;
      const doc = labDoc();
      doc.clientID = this.#freshId();
      this.#replicas.push(
        this.#createReplica(slot, doc, { ...DEFAULT_NETWORK, ...this.#scenario.network[slot] }),
      );
    }
    this.#changed();
  }

  /** Plugs a client's cable in, or cuts it. */
  setConnected(slot: Slot, connected: boolean): void {
    const replica = this.#find(slot);
    if (!replica) return;
    this.#setOnline(replica, connected);
    // A plugged cable is noticed at the next reconnect attempt, as with a real network.
    this.#changed();
  }

  setNetwork(slot: Slot, network: Partial<NetworkSettings>): void {
    const replica = this.#find(slot);
    if (!replica) return;
    replica.network = { ...replica.network, ...network };
    replica.link.set(linkConditions(replica.network));
    this.#changed();
  }

  /** Plugs every cable back in. */
  healAll(): void {
    for (const replica of this.#replicas) this.#setOnline(replica, true);
    this.#changed();
  }

  /**
   * Random edits, deletions and cable cuts on the visible clients, then every cable plugged back
   * in. The verdict must end up converged.
   */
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
        const roll = random();
        if (roll < 0.55) {
          const texts = textNodes(replica.doc);
          if (texts.length > 0) {
            const text = pick(texts);
            const at = Math.floor(random() * (text.length + 1));
            text.insert(at, `${pick(WORDS)} `);
          }
        } else if (roll < 0.8) {
          const texts = textNodes(replica.doc).filter((text) => text.length > 0);
          if (texts.length > 0) {
            const text = pick(texts);
            const at = Math.floor(random() * text.length);
            text.delete(at, Math.min(1 + Math.floor(random() * 4), text.length - at));
          }
        } else if (roll < 0.9) {
          this.#setOnline(replica, !replica.link.conditions.online);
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

  destroy(): void {
    if (this.#destroyed) return;
    this.stop();
    this.#destroyed = true;
    this.history.dispose();
    clearTimeout(this.#notifyTimer);
    this.#listeners.clear();
  }

  #createHost(): RoomHost {
    // Rooms stay resident: the lab's relay lives only as long as the page.
    return new RoomHost({ log: this.#log, idleRoomMs: 60 * 60 * 1000 });
  }

  /** A client id never used in this room: joiners after the first line-up count up from 8000. */
  #freshId(): number {
    while (this.#usedIds.has(this.#nextId)) this.#nextId++;
    const id = this.#nextId++;
    this.#usedIds.add(id);
    return id;
  }

  /** Plugs or cuts a cable; a change is logged with that client. */
  #setOnline(replica: ReplicaEntry, online: boolean): void {
    const changed = replica.link.conditions.online !== online;
    replica.link.setOnline(online);
    if (!changed) return;
    this.history.cable(replica.slot, online);
    this.inspector.network(
      replica.slot,
      online ? `cable plugged on ${replica.letter}` : `cable cut on ${replica.letter}`,
    );
  }

  /** Client id behind a relay connection (`client-A`, …), while that client is in the lab. */
  #clientOfPeer(peerId: string | undefined): number | undefined {
    const letter = peerId ? /^client-(\w+)$/.exec(peerId)?.[1] : undefined;
    return letter
      ? this.#replicas.find((replica) => replica.letter === letter)?.clientId
      : undefined;
  }

  #find(slot: Slot): ReplicaEntry | undefined {
    return this.#replicas.find((replica) => replica.slot === slot);
  }

  #createReplica(
    slot: Slot,
    doc: Y.Doc,
    network: NetworkSettings,
    seed?: { readonly update: Uint8Array; readonly local: boolean },
  ): ReplicaEntry {
    const room = this.room;
    const host = this.#host;
    const letter = letterOf(slot);
    const link = new SimulatedLink({
      accept: (socket) => host.accept(room, socket, `client-${letter}`),
      random: this.#random,
      ...linkConditions(network),
      onFrame: (frame) => this.#onFrame(slot, frame),
      onFrameSettled: (id, outcome) => this.#onFrameSettled(slot, id, outcome),
    });
    const provider = new SyncProvider(doc, room, link.transport, {
      writerId: `lab-${slot}`,
      backoff: { baseMs: 300, maxMs: 2500 },
      // Above the link's current worst round trip, with headroom for timers, so a handshake on
      // a slow link is never mistaken for a lost one while lost frames are still noticed fast.
      ackTimeoutMs: () => ackTimeoutFor(this.#find(slot)?.network ?? network),
      // Lost frames are repaired by the next handshake.
      resyncIntervalMs: 1500,
    });
    // The same presence fields as the app: carets and selections render through one path.
    provider.awareness.setLocalStateField('user', presenceUser({ name: `Client ${letter}`, slot }));
    this.inspector.attach(slot, letter, doc, provider, seed);
    this.history.attach({ slot, letter, name: `Client ${letter}` }, doc, provider, {
      settled: () => provider.synced && provider.pendingUpdates === 0,
      watch: (listener) => {
        provider.on('pending', listener);
        provider.on('status', listener);
        return () => {
          provider.off('pending', listener);
          provider.off('status', listener);
        };
      },
    });
    const onChange = () => this.#changed();
    provider.on('status', onChange);
    provider.on('pending', onChange);
    doc.on('update', onChange);
    return {
      slot,
      letter,
      name: `Client ${letter}`,
      clientId: doc.clientID,
      doc,
      provider,
      link,
      network,
      stopListening: () => {
        provider.off('status', onChange);
        provider.off('pending', onChange);
        doc.off('update', onChange);
      },
    };
  }

  #dispose(replica: ReplicaEntry): void {
    replica.stopListening();
    this.inspector.detach(replica.slot);
    this.history.detach(replica.slot);
    this.#opened.delete(`${replica.slot}:Hello`);
    this.#opened.delete(`${replica.slot}:Diff`);
    this.#packets = this.#packets.filter((packet) => packet.slot !== replica.slot);
    void replica.provider.destroyAsync().finally(() => replica.doc.destroy());
  }

  #onFrame(slot: Slot, frame: LinkFrame): void {
    const description = describeFrame(frame.frame);
    if (description.carriesUpdate && frame.direction === 'down') {
      // Periodic handshakes resend what the client already has (a Diff of deletions it has
      // applied); only frames that would change its document count as changes on the way.
      const doc = this.#find(slot)?.doc;
      const update = updateOf(frame.frame);
      if (doc && update && !changesDocument(doc, update)) description.carriesUpdate = false;
    }
    const connection = this.#find(slot)?.link.stats.connections ?? 0;
    const opensConnection =
      (description.kind === 'Hello' && frame.direction === 'up') ||
      (description.kind === 'Diff' && frame.direction === 'down')
        ? this.#opened.get(`${slot}:${description.kind}`) !== connection
        : false;
    if (opensConnection) this.#opened.set(`${slot}:${description.kind}`, connection);
    const notable = description.carriesUpdate || opensConnection;
    this.#packets.push({
      key: `${slot}-${this.#generation}-${frame.id}`,
      slot,
      direction: frame.direction,
      ...description,
      bytes: frame.frame.length,
      sentAt: frame.sentAt,
      arriveAt: frame.arriveAt,
      outcome: undefined,
      ackedAfterMs: undefined,
      notable,
    });
    if (this.#packets.length > PACKET_HISTORY) {
      // Drop the oldest settled packets first; frames still on the wire stay visible.
      const excess = this.#packets.length - PACKET_HISTORY;
      let removed = 0;
      this.#packets = this.#packets.filter(
        (packet) => packet.outcome === undefined || removed++ >= excess,
      );
    }
    this.#changed();
  }

  #onFrameSettled(slot: Slot, id: number, outcome: FrameOutcome): void {
    const key = `${slot}-${this.#generation}-${id}`;
    const packet = this.#packets.find((candidate) => candidate.key === key);
    if (!packet) return;
    packet.outcome = outcome;
    if (outcome === 'delivered' && packet.kind === 'Ack' && packet.ref !== undefined) {
      const now = Date.now();
      for (const update of this.#packets) {
        if (
          update.slot === slot &&
          update.direction === 'up' &&
          update.kind === 'Update' &&
          update.outcome === 'delivered' &&
          update.ackedAfterMs === undefined &&
          update.ref !== undefined &&
          update.ref === packet.ref
        ) {
          update.ackedAfterMs = now - update.sentAt;
        }
      }
    }
    this.#changed();
  }

  #scriptApi(generation: number): ScriptApi {
    let failed = false;
    const guard = () => {
      if (failed || generation !== this.#generation) throw new Aborted();
    };
    /** Runs a step; a failure stops every other step of the script at its next action. */
    const step = async <T>(run: () => Promise<T> | T): Promise<T> => {
      try {
        return await run();
      } catch (error) {
        failed = true;
        throw error;
      }
    };
    const replica = (slot: Slot) => {
      guard();
      const found = this.#find(slot);
      if (!found) throw new Aborted();
      return found;
    };
    const typeAt = async (slot: Slot, spot: TextSpot, text: string) => {
      let position = Y.createRelativePositionFromTypeIndex(spot.text, spot.index);
      for (const char of text) {
        const { doc } = replica(slot);
        const absolute = Y.createAbsolutePositionFromRelativePosition(position, doc);
        if (!absolute) return;
        spot.text.insert(absolute.index, char);
        // Stick to the character just typed, so the next one follows it whatever arrives.
        position = Y.createRelativePositionFromTypeIndex(spot.text, absolute.index + 1, -1);
        await sleep(TYPE_DELAY_MS);
      }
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
        typeAt(slot, locate(replica(slot).doc, needle, edge), text),
      erase: async (slot, needle) => {
        const spot = locate(replica(slot).doc, needle, 'start');
        const start = Y.createRelativePositionFromTypeIndex(spot.text, spot.index);
        for (let left = needle.length; left > 0; left--) {
          const absolute = Y.createAbsolutePositionFromRelativePosition(start, replica(slot).doc);
          if (!absolute) return;
          spot.text.delete(absolute.index + left - 1, 1);
          await sleep(TYPE_DELAY_MS);
        }
      },
      deleteBlock: (slot, needle) => deleteBlock(replica(slot).doc, needle),
      addListItem: async (slot, needle, text) => {
        const created = addListItemAfter(replica(slot).doc, needle);
        await typeAt(slot, { text: created, index: 0 }, text);
      },
      together: async (...steps) => {
        // Wait for every step to stop before reporting a failure, so nothing keeps typing
        // after the script has ended.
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

  #buildSnapshot(): LabSnapshot {
    const labels = new Map(this.#replicas.map((replica) => [replica.clientId, replica.letter]));
    const replicas = this.#replicas.map((replica): ReplicaSnapshot => {
      const status = replica.provider.status;
      const online = replica.link.conditions.online;
      const cable: CableState = !online
        ? 'offline'
        : status === 'online' || status === 'syncing' || status === 'synced'
          ? 'online'
          : 'reconnecting';
      const known = Y.decodeStateVector(Y.encodeStateVector(replica.doc));
      const vector = [
        ...this.#replicas.map((other) => ({
          label: other.letter,
          clock: known.get(other.clientId) ?? 0,
        })),
        ...[...known]
          .filter(([client]) => !labels.has(client))
          .sort(([a], [b]) => a - b)
          .map(([client, clock]) => ({ label: String(client), clock })),
      ];
      return {
        replica,
        cable,
        status,
        pending: replica.provider.pendingUpdates,
        reconnectAt: online ? replica.provider.reconnectAt : undefined,
        network: replica.network,
        state: canonicalState(replica.doc),
        hash: stateHash(replica.doc),
        vector,
        stats: { ...replica.link.stats },
      };
    });
    const onWire = this.#packets.filter(
      (packet) => packet.outcome === undefined && packet.carriesUpdate,
    ).length;
    return {
      scenario: this.#scenario,
      room: this.room,
      replicas,
      packets: this.#packets.map((packet) => ({ ...packet })),
      verdict: verdict(
        replicas.map((replica) => ({
          letter: replica.replica.letter,
          state: replica.state,
          hash: replica.hash,
          connected: replica.cable !== 'offline',
          synced: replica.status === 'synced',
          pending: replica.pending,
        })),
        onWire,
      ),
      logSize: this.#log.size(this.room),
      playing: this.#playing,
      fuzz: this.#fuzz,
      baseline: this.#baseline,
    };
  }
}

/**
 * A lab client's document. Deleted content is kept (no garbage collection) so the inspector can
 * show tombstones with their text; the relay collects it, as a real relay does.
 */
const labDoc = () => new Y.Doc({ gc: false });

function linkConditions(network: NetworkSettings) {
  return {
    latencyMs: network.latencyMs,
    jitterMs: network.jitterMs,
    dropRate: network.dropPercent / 100,
  };
}

/** Worst round trip the link can take right now, doubled for timer slack, plus a second. */
export const ackTimeoutFor = (network: NetworkSettings): number =>
  2 * 2 * (network.latencyMs + network.jitterMs) + 1000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Words the fuzzer types. */
const WORDS = [
  'merge',
  'offline',
  'relay',
  'tombstone',
  'origin',
  'vector',
  'clock',
  'replica',
  'update',
  'snapshot',
];
