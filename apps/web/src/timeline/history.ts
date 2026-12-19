import * as Y from 'yjs';
import type { Slot } from '../lab/scenarios';
import { deleteSetRanges, indexRanges, subtractRanges, type UnitRange } from './ranges';

/** A client that took part in a recording. */
export interface HistoryClient {
  readonly slot: Slot;
  readonly letter: string;
  readonly name: string;
  readonly clientId: number;
  /** When it left the lab; missing if it stayed to the end. */
  readonly leftAt?: number | undefined;
}

/** One change a client made itself, exactly as Yjs emitted it. */
export interface RecordedUpdate {
  readonly slot: Slot;
  readonly client: number;
  /** Milliseconds since the recording started; never less than the update before. */
  readonly at: number;
  readonly update: Uint8Array;
  /**
   * When the relay had it from this client: its insertions in the relay's state, and its
   * deletions carried by a message from this client or acknowledged to it. Missing if it never
   * got there.
   */
  readonly reachedAt?: number | undefined;
}

/** A client's cable plugged in or cut. */
export interface CableEvent {
  readonly slot: Slot;
  readonly client: number;
  readonly at: number;
  readonly online: boolean;
  /** Updates recorded before it: where it sits among them when they share a millisecond. */
  readonly position: number;
}

/**
 * Everything the timeline replays, as it happened: the starting content, then every update the
 * clients made with its time and author, when it reached the relay, and cable cuts. Updates are
 * kept in the order they were made; that order, not their time, is the order of the replay.
 */
export interface History {
  readonly title: string;
  readonly room: string;
  /** Wall-clock time the recording started. */
  readonly startedAt: number;
  /** Length of the recording in milliseconds. */
  readonly duration: number;
  /** Starting content every client began with (an empty update for none). */
  readonly base: Uint8Array;
  readonly clients: readonly HistoryClient[];
  readonly updates: readonly RecordedUpdate[];
  readonly cables: readonly CableEvent[];
}

/** Updates the relay committed, with the client whose connection sent each. */
export interface RelayFeed {
  /** The relay's committed state. */
  readonly doc: Y.Doc;
  /** Calls `listener` after each committed update; returns a function that stops it. */
  subscribe(listener: (update: Uint8Array, sender: number | undefined) => void): () => void;
}

/** Whether the relay acknowledged every local update of one client. */
export interface AckFeed {
  /** Every local update made so far was acknowledged. */
  settled(): boolean;
  /** Calls `listener` whenever that may have changed; returns a function that stops it. */
  watch(listener: () => void): () => void;
}

interface PendingUpdate {
  readonly index: number;
  readonly client: number;
  /** Clock after the last unit it inserted for its own client; 0 once the relay has them. */
  end: number;
  /** Deleted ranges no message of this client has carried to the relay yet. */
  deletes: UnitRange[];
}

interface Attached {
  readonly client: HistoryClient;
  readonly stop: () => void;
}

type MutableUpdate = { -readonly [K in keyof RecordedUpdate]: RecordedUpdate[K] };
type MutableClient = { -readonly [K in keyof HistoryClient]: HistoryClient[K] };

/** End clock of `client`'s own insertions in `update`, and the ranges it deletes. */
function footprint(update: Uint8Array, client: number) {
  const { structs, ds } = Y.decodeUpdate(update);
  let end = 0;
  for (const struct of structs) {
    if (struct.id.client === client) end = Math.max(end, struct.id.clock + struct.length);
  }
  return { end, deletes: deleteSetRanges(ds) };
}

/** An update with nothing in it. */
export const EMPTY_UPDATE = new Uint8Array([0, 0]);

/**
 * Records the history of one lab run for the timeline. Every local update of every client is kept
 * whole (they are small: one keystroke each), in the order they were made, so the run can be
 * replayed exactly. {@link capture} returns a copy; the recorder keeps going for the next one.
 *
 * Delivery is tracked per update. Insertions are unique to their author, so the relay holding
 * them is enough. A deletion is not: another client may have deleted the same unit already, so
 * it counts only once a message from this client carried it to the relay, or the relay
 * acknowledged everything this client sent.
 */
export class HistoryRecorder {
  readonly #now: () => number;
  #title = '';
  #room = '';
  #startedAt = 0;
  #base: Uint8Array = EMPTY_UPDATE;
  #clients = new Map<number, MutableClient>();
  #updates: MutableUpdate[] = [];
  #cables: CableEvent[] = [];
  #pending: PendingUpdate[] = [];
  #attached = new Map<Slot, Attached>();
  #stopRelay: () => void = () => undefined;
  #relay: RelayFeed | undefined;
  #lastAt = 0;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** Updates recorded so far. */
  get size(): number {
    return this.#updates.length;
  }

  /** Starts over for a new run. `relay` tells when updates reach the relay. */
  reset(options: {
    readonly title: string;
    readonly room: string;
    readonly base?: Uint8Array | undefined;
    readonly relay?: RelayFeed | undefined;
  }): void {
    this.#stopAll();
    this.#title = options.title;
    this.#room = options.room;
    this.#startedAt = this.#now();
    this.#lastAt = 0;
    this.#base = options.base ?? EMPTY_UPDATE;
    this.#clients = new Map();
    this.#updates = [];
    this.#cables = [];
    this.#pending = [];
    this.#relay = options.relay;
    this.#stopRelay =
      options.relay?.subscribe((update, sender) => this.#onRelayUpdate(update, sender)) ??
      (() => undefined);
  }

  /**
   * Records a client's own changes. `remoteOrigin` is the transaction origin of changes that
   * arrive from elsewhere (its sync provider); those are not recorded. `acks` says when the relay
   * acknowledged everything the client sent.
   */
  attach(
    client: Omit<HistoryClient, 'clientId' | 'leftAt'>,
    doc: Y.Doc,
    remoteOrigin: unknown,
    acks?: AckFeed,
  ): void {
    this.detach(client.slot);
    const entry: MutableClient = { ...client, clientId: doc.clientID, leftAt: undefined };
    this.#clients.set(doc.clientID, entry);
    const onUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === remoteOrigin) return;
      this.#record(client.slot, doc.clientID, update);
    };
    doc.on('update', onUpdate);
    const onAcks = () => {
      if (acks?.settled()) this.#delivered(doc.clientID, () => true);
    };
    const stopAcks = acks?.watch(onAcks);
    this.#attached.set(client.slot, {
      client: entry,
      stop: () => {
        doc.off('update', onUpdate);
        stopAcks?.();
      },
    });
  }

  /** Stops recording a client that leaves; what it did stays in the history. */
  detach(slot: Slot): void {
    const attached = this.#attached.get(slot);
    if (!attached) return;
    attached.stop();
    this.#attached.delete(slot);
    const client = this.#clients.get(attached.client.clientId);
    if (client) client.leftAt = this.#elapsed();
  }

  /** A client's cable was plugged in or cut. */
  cable(slot: Slot, online: boolean): void {
    const attached = this.#attached.get(slot);
    if (!attached) return;
    this.#cables.push({
      slot,
      client: attached.client.clientId,
      at: this.#elapsed(),
      online,
      position: this.#updates.length,
    });
  }

  /** The recording so far, as an independent copy. */
  capture(): History {
    return {
      title: this.#title,
      room: this.#room,
      startedAt: this.#startedAt,
      duration: this.#elapsed(),
      base: this.#base,
      clients: [...this.#clients.values()]
        .map((client) => ({ ...client }))
        .sort((a, b) => a.slot.localeCompare(b.slot) || a.clientId - b.clientId),
      updates: this.#updates.map((update) => ({ ...update })),
      cables: [...this.#cables],
    };
  }

  /** Stops listening to every document and to the relay. */
  dispose(): void {
    this.#stopAll();
    this.#relay = undefined;
  }

  #stopAll(): void {
    for (const attached of this.#attached.values()) attached.stop();
    this.#attached.clear();
    this.#stopRelay();
    this.#stopRelay = () => undefined;
  }

  /** Time since the start; it never goes back, so recording order and time order agree. */
  #elapsed(): number {
    this.#lastAt = Math.max(this.#lastAt, this.#now() - this.#startedAt);
    return this.#lastAt;
  }

  #record(slot: Slot, client: number, update: Uint8Array): void {
    const at = this.#elapsed();
    const index = this.#updates.length;
    this.#updates.push({ slot, client, at, update, reachedAt: undefined });
    if (!this.#relay) return;
    const { end, deletes } = footprint(update, client);
    if (end === 0 && deletes.length === 0) {
      // Nothing to deliver.
      (this.#updates[index] as MutableUpdate).reachedAt = at;
      return;
    }
    this.#pending.push({ index, client, end, deletes });
  }

  #onRelayUpdate(update: Uint8Array, sender: number | undefined): void {
    const relay = this.#relay;
    if (!relay || this.#pending.length === 0) return;
    const known = Y.decodeStateVector(Y.encodeStateVector(relay.doc));
    let carried: ReturnType<typeof indexRanges> | undefined;
    for (const pending of this.#pending) {
      if (pending.end > 0 && pending.end <= (known.get(pending.client) ?? 0)) pending.end = 0;
      if (sender !== undefined && pending.client === sender && pending.deletes.length > 0) {
        carried ??= indexRanges(deleteSetRanges(Y.decodeUpdate(update).ds));
        pending.deletes = subtractRanges(pending.deletes, carried);
      }
    }
    this.#delivered(undefined, (pending) => pending.end === 0 && pending.deletes.length === 0);
  }

  /** Marks pending updates (of `client`, or of anyone) that `done` accepts as delivered now. */
  #delivered(client: number | undefined, done: (pending: PendingUpdate) => boolean): void {
    if (this.#pending.length === 0) return;
    let at: number | undefined;
    this.#pending = this.#pending.filter((pending) => {
      if ((client !== undefined && pending.client !== client) || !done(pending)) return true;
      at ??= this.#elapsed();
      const update = this.#updates[pending.index];
      if (update) update.reachedAt = at;
      return false;
    });
  }
}
