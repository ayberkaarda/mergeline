import * as Y from 'yjs';
import type { Slot } from '../lab/scenarios';

/** A client that took part in a recording. */
export interface HistoryClient {
  readonly slot: Slot;
  readonly letter: string;
  readonly name: string;
  readonly clientId: number;
}

/** One change a client made itself, exactly as Yjs emitted it. */
export interface RecordedUpdate {
  readonly slot: Slot;
  readonly client: number;
  /** Milliseconds since the recording started. */
  readonly at: number;
  readonly update: Uint8Array;
  /** When the relay had integrated all of it; missing if it never got there. */
  readonly reachedAt?: number | undefined;
}

/** A cable plugged in or cut. */
export interface CableEvent {
  readonly slot: Slot;
  readonly at: number;
  readonly online: boolean;
}

/** Changes from elsewhere that a client applied to its document. */
export interface ReceiptEvent {
  readonly slot: Slot;
  readonly at: number;
}

/**
 * Everything the timeline replays, as it happened: the starting content, then every update the
 * clients made with its time and author, when it reached the relay, cable cuts and receipts.
 */
export interface History {
  readonly title: string;
  readonly room: string;
  /** Wall-clock time the recording started. */
  readonly startedAt: number;
  /** Length of the recording in milliseconds. */
  readonly duration: number;
  /** Starting content every client began with (empty for none). */
  readonly base: Uint8Array;
  readonly clients: readonly HistoryClient[];
  readonly updates: readonly RecordedUpdate[];
  readonly cables: readonly CableEvent[];
  readonly receipts: readonly ReceiptEvent[];
}

interface PendingUpdate {
  readonly index: number;
  readonly client: number;
  /** Clock after the last unit it inserted for its own client; 0 for none. */
  readonly end: number;
  readonly deletes: readonly { client: number; clock: number; len: number }[];
}

type MutableUpdate = { -readonly [K in keyof RecordedUpdate]: RecordedUpdate[K] };

/** End clock of `client`'s own insertions in `update`, and the ranges it deletes. */
function footprint(update: Uint8Array, client: number) {
  const { structs, ds } = Y.decodeUpdate(update);
  let end = 0;
  for (const struct of structs) {
    if (struct.id.client === client) end = Math.max(end, struct.id.clock + struct.length);
  }
  const deletes: { client: number; clock: number; len: number }[] = [];
  for (const [owner, ranges] of ds.clients) {
    for (const { clock, len } of ranges) deletes.push({ client: owner, clock, len });
  }
  return { end, deletes };
}

/**
 * Records the history of one lab run for the timeline. Every local update of every client is kept
 * whole (they are small: one keystroke each), so the run can be replayed exactly. Recording stops
 * at {@link capture}, which returns a copy; the recorder keeps going for the next capture.
 */
export class HistoryRecorder {
  readonly #now: () => number;
  #title = '';
  #room = '';
  #startedAt = 0;
  #base: Uint8Array = new Uint8Array([0, 0]);
  #clients = new Map<number, HistoryClient>();
  #updates: MutableUpdate[] = [];
  #cables: CableEvent[] = [];
  #receipts: ReceiptEvent[] = [];
  #pending: PendingUpdate[] = [];
  #detach = new Map<Slot, () => void>();
  #stopRelay: () => void = () => undefined;
  #relay: Y.Doc | undefined;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** Updates recorded so far. */
  get size(): number {
    return this.#updates.length;
  }

  /**
   * Starts over for a new run. `relay` is the relay's committed document: an update counts as
   * delivered once the relay has integrated all of it.
   */
  reset(options: {
    readonly title: string;
    readonly room: string;
    readonly base?: Uint8Array | undefined;
    readonly relay?: Y.Doc | undefined;
  }): void {
    for (const detach of this.#detach.values()) detach();
    this.#detach.clear();
    this.#stopRelay();
    this.#title = options.title;
    this.#room = options.room;
    this.#startedAt = this.#now();
    this.#base = options.base ?? new Uint8Array([0, 0]);
    this.#clients = new Map();
    this.#updates = [];
    this.#cables = [];
    this.#receipts = [];
    this.#pending = [];
    this.#relay = options.relay;
    const relay = options.relay;
    if (relay) {
      const onRelayUpdate = () => this.#checkDelivered();
      relay.on('update', onRelayUpdate);
      this.#stopRelay = () => relay.off('update', onRelayUpdate);
    } else {
      this.#stopRelay = () => undefined;
    }
  }

  /**
   * Records a client's own changes. `remoteOrigin` is the transaction origin of changes that
   * arrive from elsewhere (its sync provider); those are noted as receipts, not recorded.
   */
  attach(client: Omit<HistoryClient, 'clientId'>, doc: Y.Doc, remoteOrigin: unknown): void {
    this.#detach.get(client.slot)?.();
    this.#clients.set(doc.clientID, { ...client, clientId: doc.clientID });
    const onUpdate = (update: Uint8Array, origin: unknown) => {
      const at = this.#elapsed();
      if (origin === remoteOrigin) {
        this.#receipts.push({ slot: client.slot, at });
        return;
      }
      this.#record(client.slot, doc.clientID, at, update);
    };
    doc.on('update', onUpdate);
    this.#detach.set(client.slot, () => doc.off('update', onUpdate));
  }

  /** Stops recording a client that leaves; what it did stays in the history. */
  detach(slot: Slot): void {
    this.#detach.get(slot)?.();
    this.#detach.delete(slot);
  }

  /** A client's cable was plugged in or cut. */
  cable(slot: Slot, online: boolean): void {
    this.#cables.push({ slot, at: this.#elapsed(), online });
  }

  /** The recording so far, as an independent copy. */
  capture(): History {
    return {
      title: this.#title,
      room: this.#room,
      startedAt: this.#startedAt,
      duration: this.#elapsed(),
      base: this.#base,
      clients: [...this.#clients.values()].sort(
        (a, b) => a.slot.localeCompare(b.slot) || a.clientId - b.clientId,
      ),
      updates: this.#updates.map((update) => ({ ...update })),
      cables: [...this.#cables],
      receipts: [...this.#receipts],
    };
  }

  /** Stops listening to every document. */
  dispose(): void {
    for (const detach of this.#detach.values()) detach();
    this.#detach.clear();
    this.#stopRelay();
    this.#stopRelay = () => undefined;
    this.#relay = undefined;
  }

  #elapsed(): number {
    return Math.max(0, this.#now() - this.#startedAt);
  }

  #record(slot: Slot, client: number, at: number, update: Uint8Array): void {
    const index = this.#updates.length;
    this.#updates.push({ slot, client, at, update, reachedAt: undefined });
    if (!this.#relay) return;
    const { end, deletes } = footprint(update, client);
    this.#pending.push({ index, client, end, deletes });
  }

  /** Marks the updates the relay now holds completely as delivered. */
  #checkDelivered(): void {
    const relay = this.#relay;
    if (!relay || this.#pending.length === 0) return;
    const at = this.#elapsed();
    const known = Y.decodeStateVector(Y.encodeStateVector(relay));
    let deleted: ReturnType<typeof Y.createDeleteSetFromStructStore> | undefined;
    this.#pending = this.#pending.filter((pending) => {
      if (pending.end > (known.get(pending.client) ?? 0)) return true;
      if (pending.deletes.length > 0) {
        deleted ??= Y.createDeleteSetFromStructStore(relay.store);
        const set = deleted;
        const missing = pending.deletes.some(({ client, clock, len }) => {
          for (let unit = clock; unit < clock + len; unit++) {
            if (!Y.isDeleted(set, Y.createID(client, unit))) return true;
          }
          return false;
        });
        if (missing) return true;
      }
      const update = this.#updates[pending.index];
      if (update) update.reachedAt = at;
      return false;
    });
  }
}
