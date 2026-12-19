import { LOCAL_ORIGIN, type WasmTextDoc } from '@mergeline/crdt-wasm';
import {
  backoffDelay,
  type BackoffOptions,
  decodeMessage,
  encodeMessage,
  type Message,
  MessageType,
  type SyncStatus,
  type Transport,
  type TransportFactory,
} from '@mergeline/sync';
import {
  type CrdtVector,
  decodeUpdate,
  decodeVector,
  DeleteSet,
  deletesMissingFrom,
  hasMoreThan,
} from './wire';

export interface CrdtClientOptions {
  readonly room: string;
  readonly transport: TransportFactory;
  readonly backoff?: BackoffOptions;
  /** How long an update may wait for its acknowledgement before it is sent again. */
  readonly ackTimeoutMs?: () => number;
  /** A handshake this often while connected repairs frames the link lost. */
  readonly resyncIntervalMs?: number;
}

/** Origin of updates that arrived from the relay. */
export const REMOTE_ORIGIN = 'relay';

interface Outgoing {
  readonly ref: number;
  /** When it was put on the wire; undefined while it waits for a connection. */
  sentAt: number | undefined;
}

/**
 * Syncs one Mergeline CRDT document with a {@link CrdtRelay}, like the Yjs provider does with
 * the relay: a Hello with the state vector, the relay's Diff, then live Updates acknowledged by
 * the relay. Every update stays queued until the relay acknowledges that very update; edits made
 * while disconnected, and updates whose acknowledgement is overdue, go out again as one catch-up
 * update after the next handshake. Reconnects back off; a periodic handshake repairs lost frames,
 * deletions included: the relay's Diff carries its delete set.
 */
export class CrdtSyncClient {
  readonly #doc: WasmTextDoc;
  readonly #options: CrdtClientOptions;
  readonly #listeners = new Set<() => void>();
  readonly #stopDoc: () => void;
  #transport: Transport | undefined;
  #open = false;
  #handshaken = false;
  #helloSentAt: number | undefined;
  #queue: Outgoing[] = [];
  #nextRef = 1;
  #attempt = 0;
  #status: SyncStatus = 'connecting';
  #reconnectAt: number | undefined;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #resyncTimer: ReturnType<typeof setInterval> | undefined;
  #destroyed = false;

  constructor(doc: WasmTextDoc, options: CrdtClientOptions) {
    this.#doc = doc;
    this.#options = options;
    this.#stopDoc = doc.onUpdate((update, origin) => {
      if (origin === LOCAL_ORIGIN) this.#local(update);
    });
    this.#connect();
  }

  get status(): SyncStatus {
    return this.#status;
  }

  /** Connected, handshake done and every local update acknowledged. */
  get synced(): boolean {
    return this.#status === 'synced';
  }

  /** Local updates the relay has not acknowledged yet. */
  get pendingUpdates(): number {
    return this.#queue.length;
  }

  /** When the next reconnect attempt is due, while waiting for one. */
  get reconnectAt(): number | undefined {
    return this.#reconnectAt;
  }

  /** Listens to status and queue changes. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#stopDoc();
    clearTimeout(this.#reconnectTimer);
    clearInterval(this.#resyncTimer);
    this.#transport?.close(1000, 'client left');
    this.#transport = undefined;
    this.#listeners.clear();
  }

  #connect(): void {
    if (this.#destroyed) return;
    this.#reconnectAt = undefined;
    this.#setStatus('connecting');
    const transport = this.#options.transport({
      onOpen: () => {
        if (this.#transport !== transport) return;
        this.#open = true;
        this.#setStatus('syncing');
        this.#hello();
        this.#resyncTimer = setInterval(
          () => this.#resync(),
          this.#options.resyncIntervalMs ?? 1500,
        );
      },
      onMessage: (frame) => {
        if (this.#transport === transport) this.#receive(frame);
      },
      onClose: () => {
        if (this.#transport === transport) this.#closed();
      },
    });
    this.#transport = transport;
  }

  #closed(): void {
    this.#transport = undefined;
    this.#open = false;
    this.#handshaken = false;
    this.#helloSentAt = undefined;
    clearInterval(this.#resyncTimer);
    // Whatever was in flight may be lost: it goes out again after the next handshake.
    for (const entry of this.#queue) entry.sentAt = undefined;
    if (this.#destroyed) return;
    const delay = backoffDelay(this.#attempt++, this.#options.backoff);
    this.#reconnectAt = Date.now() + delay;
    this.#setStatus('offline');
    this.#reconnectTimer = setTimeout(() => this.#connect(), delay);
  }

  #hello(): void {
    this.#helloSentAt = Date.now();
    this.#send({
      type: MessageType.Hello,
      docId: this.#options.room,
      token: '',
      stateVector: this.#doc.encodeStateVector(),
    });
  }

  /** Another handshake, unless one is still on its way. */
  #resync(): void {
    if (!this.#open) return;
    const outstanding =
      this.#helloSentAt !== undefined && Date.now() - this.#helloSentAt < this.#ackTimeout();
    if (!outstanding) this.#hello();
  }

  #ackTimeout(): number {
    return this.#options.ackTimeoutMs?.() ?? 3000;
  }

  #receive(frame: Uint8Array): void {
    let message: Message;
    try {
      message = decodeMessage(frame);
    } catch {
      return;
    }
    switch (message.type) {
      case MessageType.Diff:
        this.#diff(message.update, message.stateVector);
        return;
      case MessageType.Update:
        try {
          this.#doc.applyUpdate(message.update, REMOTE_ORIGIN);
        } catch {
          // Something from the relay could not be applied: this replica may now lack changes
          // the relay holds, so it is not synced until a fresh handshake succeeds.
          this.#handshakeFailed();
          this.#resync();
        }
        return;
      case MessageType.Ack:
        // Only the acknowledged update leaves the queue: an earlier one may have been lost.
        this.#queue = this.#queue.filter((entry) => entry.ref !== message.ref);
        this.#refreshStatus();
        return;
      case MessageType.Error:
        this.#transport?.close(1000, message.message);
        return;
      default:
        return;
    }
  }

  #diff(update: Uint8Array, vectorBytes: Uint8Array): void {
    // The handshake was answered; whatever happens next, the following one may go out.
    this.#helloSentAt = undefined;
    let relayVector: CrdtVector;
    let relayDeletes: DeleteSet;
    try {
      relayVector = decodeVector(vectorBytes);
      relayDeletes = new DeleteSet(decodeUpdate(update).deletes);
      this.#doc.applyUpdate(update, REMOTE_ORIGIN);
    } catch {
      // A Diff that cannot be read or applied changes nothing and settles nothing: the periodic
      // handshake asks again.
      this.#handshakeFailed();
      return;
    }
    const now = Date.now();
    const overdue = this.#queue.some(
      (entry) => entry.sentAt === undefined || now - entry.sentAt > this.#ackTimeout(),
    );
    // A Diff carries the relay's whole delete set, so a deletion it lacks shows up here even
    // when no queued update would bring it.
    const relayLacks =
      hasMoreThan(decodeVector(this.#doc.encodeStateVector()), relayVector) ||
      deletesMissingFrom(this.#doc.items(), relayDeletes);
    if (overdue || relayLacks) {
      // One update with everything the relay lacks (and every deletion) covers the whole queue.
      const ref = this.#nextRef++;
      this.#queue = [{ ref, sentAt: now }];
      this.#send({
        type: MessageType.Update,
        ref,
        update: this.#doc.encodeUpdateSince(vectorBytes),
      });
    }
    this.#handshaken = true;
    this.#attempt = 0;
    this.#refreshStatus();
  }

  #handshakeFailed(): void {
    this.#handshaken = false;
    this.#helloSentAt = undefined;
    this.#refreshStatus();
  }

  #local(update: Uint8Array): void {
    const ref = this.#nextRef++;
    const live = this.#open && this.#handshaken;
    this.#queue.push({ ref, sentAt: live ? Date.now() : undefined });
    if (live) this.#send({ type: MessageType.Update, ref, update });
    this.#refreshStatus();
  }

  #send(message: Message): void {
    this.#transport?.send(encodeMessage(message));
  }

  #refreshStatus(): void {
    if (!this.#open) return;
    this.#setStatus(this.#handshaken && this.#queue.length === 0 ? 'synced' : 'syncing');
  }

  #setStatus(status: SyncStatus): void {
    this.#status = status;
    for (const listener of [...this.#listeners]) listener();
  }
}
