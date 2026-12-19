import { ObservableV2 } from 'lib0/observable';
import {
  applyAwarenessUpdate,
  Awareness,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness';
import * as Y from 'yjs';
import { backoffDelay, type BackoffOptions } from './backoff.js';
import { ChunkAssembler, encodeFrames } from './chunking.js';
import { decodeMessage, isEmptyUpdate, MessageType, ProtocolError } from './protocol.js';
import type { Message } from './protocol.js';
import { MemoryQueueStore, type OutboundQueueStore, type QueuedUpdate } from './queue.js';
import type { CloseInfo, Transport, TransportFactory } from './transport.js';

/**
 * Connection and sync state, in the order a healthy connection moves through them:
 * `connecting` (opening the transport) → `online` (Hello sent, waiting for the Diff) →
 * `syncing` (local updates not yet acknowledged) ⇄ `synced`. `offline` means no connection,
 * either between reconnect attempts or after {@link SyncProvider.disconnect}.
 */
export type SyncStatus = 'offline' | 'connecting' | 'online' | 'syncing' | 'synced';

export interface SyncError {
  /** An {@link ErrorCode} sent by the relay, or 0 for a local failure. */
  code: number;
  message: string;
}

export type SyncProviderEvents = {
  status: (status: SyncStatus) => void;
  error: (error: SyncError) => void;
};

export type TokenSource = string | (() => string | Promise<string>);

export interface SyncProviderOptions {
  /** Room token sent in Hello, or a function fetching a fresh one before every connection. */
  token?: TokenSource;
  /** Awareness instance to sync; one is created (and destroyed with the provider) if omitted. */
  awareness?: Awareness;
  /** Where unacknowledged local updates are kept. Defaults to an in-memory queue. */
  queue?: OutboundQueueStore;
  /** Connect immediately (default `true`). */
  connect?: boolean;
  backoff?: BackoffOptions;
  /** Largest frame sent; bigger messages are chunked. Must stay below the relay's limit. */
  maxFrameBytes?: number;
  /** Largest message accepted after reassembling chunks. */
  maxMessageBytes?: number;
  /** Reconnect when an update stays unacknowledged this long. */
  ackTimeoutMs?: number;
  /** Repeat the state-vector handshake this often while connected (0 = never). */
  resyncIntervalMs?: number;
  /** Merge the outbound queue into one update once it holds more entries than this. */
  maxQueueEntries?: number;
}

const CLOSE_NORMAL = 1000;
const CLOSE_PROTOCOL_ERROR = 4000;
const CLOSE_ACK_TIMEOUT = 4001;

/**
 * Keeps a Yjs document in sync with a relay room over any {@link Transport}.
 *
 * On every connection it sends Hello with the document's state vector, applies the relay's Diff,
 * and then sends exactly what the relay is missing (computed from the relay's state vector).
 * Local updates are written to the outbound queue before they are sent and leave it only when the
 * relay acknowledges them, so edits made offline survive reconnects (and reloads, with a
 * persistent queue store). Lost connections are retried with exponential backoff and full jitter.
 */
export class SyncProvider extends ObservableV2<SyncProviderEvents> {
  readonly doc: Y.Doc;
  readonly docId: string;
  readonly awareness: Awareness;
  /** Resolves once the persisted outbound queue has been loaded and applied to the document. */
  readonly ready: Promise<void>;

  readonly #transportFactory: TransportFactory;
  readonly #token: TokenSource;
  readonly #queue: OutboundQueueStore;
  readonly #ownsAwareness: boolean;
  readonly #backoff: BackoffOptions;
  readonly #maxFrameBytes: number;
  readonly #ackTimeoutMs: number;
  readonly #resyncIntervalMs: number;
  readonly #maxQueueEntries: number;
  readonly #assembler: ChunkAssembler;

  #status: SyncStatus = 'offline';
  #shouldConnect = false;
  #destroyed = false;
  #opening = false;
  #transport: Transport | undefined;
  /** Bumped for every connection attempt; events from older transports are ignored. */
  #generation = 0;
  #currentToken = '';
  #handshaken = false;
  #awaitingDiff = false;
  #attempt = 0;
  #transferId = 0;

  #pending: QueuedUpdate[] = [];
  #nextId = 1;
  #inflight = 0;
  #acked = 0;
  /** Local updates seen but not yet through the work queue. */
  #unsent = 0;
  /** Serializes queue writes, flushes and acknowledgements. */
  #work: Promise<void>;

  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #ackTimer: ReturnType<typeof setTimeout> | undefined;
  #resyncTimer: ReturnType<typeof setInterval> | undefined;
  #diffTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    doc: Y.Doc,
    docId: string,
    transport: TransportFactory,
    options: SyncProviderOptions = {},
  ) {
    super();
    this.doc = doc;
    this.docId = docId;
    this.#transportFactory = transport;
    this.#token = options.token ?? '';
    this.#queue = options.queue ?? new MemoryQueueStore();
    this.#ownsAwareness = !options.awareness;
    this.awareness = options.awareness ?? new Awareness(doc);
    this.#backoff = options.backoff ?? {};
    this.#maxFrameBytes = options.maxFrameBytes ?? 256 * 1024;
    this.#ackTimeoutMs = options.ackTimeoutMs ?? 15_000;
    this.#resyncIntervalMs = options.resyncIntervalMs ?? 0;
    this.#maxQueueEntries = options.maxQueueEntries ?? 100;
    this.#assembler = new ChunkAssembler({ maxMessageBytes: options.maxMessageBytes ?? 64 << 20 });

    this.#work = this.ready = this.#loadQueue();
    doc.on('update', this.#onDocUpdate);
    this.awareness.on('update', this.#onAwarenessUpdate);
    if (options.connect !== false) this.connect();
  }

  get status(): SyncStatus {
    return this.#status;
  }

  /** True when connected and every local update has been acknowledged. */
  get synced(): boolean {
    return this.#status === 'synced';
  }

  /** Local updates not yet acknowledged by the relay. */
  get pendingUpdates(): number {
    return this.#pending.length;
  }

  /** Resolves the next time the provider reaches `synced` (immediately if it already is). */
  whenSynced(): Promise<void> {
    if (this.synced) return Promise.resolve();
    return new Promise((resolve) => {
      const listener = (status: SyncStatus) => {
        if (status !== 'synced') return;
        this.off('status', listener);
        resolve();
      };
      this.on('status', listener);
    });
  }

  /** Starts connecting, and keeps reconnecting until {@link disconnect} or {@link destroy}. */
  connect(): void {
    if (this.#destroyed) return;
    this.#shouldConnect = true;
    if (!this.#transport && !this.#opening && this.#reconnectTimer === undefined) {
      void this.#open();
    }
  }

  /** Closes the connection and stops reconnecting. Local edits keep queueing. */
  disconnect(): void {
    this.#shouldConnect = false;
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    this.#attempt = 0;
    if (this.#transport) {
      this.#transport.close(CLOSE_NORMAL, 'client disconnect');
    } else {
      this.#generation++;
      this.#opening = false;
      this.#setStatus('offline');
    }
  }

  override destroy(): void {
    void this.destroyAsync();
  }

  /** Disconnects, detaches from the document and closes the queue store. */
  async destroyAsync(): Promise<void> {
    if (this.#destroyed) return;
    this.disconnect();
    this.#destroyed = true;
    this.doc.off('update', this.#onDocUpdate);
    this.awareness.off('update', this.#onAwarenessUpdate);
    if (this.#ownsAwareness) this.awareness.destroy();
    await this.#work;
    await this.#queue.close();
    super.destroy();
  }

  async #loadQueue(): Promise<void> {
    try {
      const entries = await this.#queue.load();
      if (entries.length === 0) return;
      this.#pending = entries;
      this.#nextId = Math.max(this.#nextId, entries.at(-1)!.id + 1);
      Y.transact(
        this.doc,
        () => {
          for (const entry of entries) Y.applyUpdate(this.doc, entry.update, this);
        },
        this,
      );
    } catch (error) {
      this.#reportLocal('could not load the outbound queue', error);
    }
  }

  async #open(): Promise<void> {
    this.#opening = true;
    const generation = ++this.#generation;
    this.#setStatus('connecting');
    try {
      await this.ready;
      const token = typeof this.#token === 'function' ? await this.#token() : this.#token;
      if (generation !== this.#generation || !this.#shouldConnect) return;
      this.#currentToken = token;
      this.#transport = this.#transportFactory({
        onOpen: () => generation === this.#generation && this.#onOpen(),
        onMessage: (data) => generation === this.#generation && this.#onMessage(data),
        onClose: (info) => generation === this.#generation && this.#onClose(info),
      });
    } catch (error) {
      if (generation !== this.#generation) return;
      this.#reportLocal('could not open a connection', error);
      this.#setStatus('offline');
      this.#scheduleReconnect();
    } finally {
      if (generation === this.#generation) this.#opening = false;
    }
  }

  #onOpen(): void {
    this.#setStatus('online');
    this.#sendHello();
    if (this.#resyncIntervalMs > 0) {
      this.#resyncTimer = setInterval(() => {
        if (this.#handshaken && !this.#awaitingDiff) this.#sendHello();
      }, this.#resyncIntervalMs);
    }
  }

  #sendHello(): void {
    this.#awaitingDiff = true;
    // A Hello or Diff lost on the way would otherwise leave the session waiting forever.
    clearTimeout(this.#diffTimer);
    if (this.#ackTimeoutMs > 0) {
      this.#diffTimer = setTimeout(() => {
        this.#diffTimer = undefined;
        this.#transport?.close(CLOSE_ACK_TIMEOUT, 'handshake timeout');
      }, this.#ackTimeoutMs);
    }
    this.#send({
      type: MessageType.Hello,
      docId: this.docId,
      token: this.#currentToken,
      stateVector: Y.encodeStateVector(this.doc),
    });
  }

  #onMessage(data: Uint8Array): void {
    let message: Message | undefined;
    try {
      message = this.#assembler.accept(decodeMessage(data));
      if (message) this.#handle(message);
    } catch (error) {
      const code = error instanceof ProtocolError ? error.code : 0;
      this.emit('error', [{ code, message: `invalid message from relay: ${String(error)}` }]);
      this.#transport?.close(CLOSE_PROTOCOL_ERROR, 'protocol error');
    }
  }

  #handle(message: Message): void {
    switch (message.type) {
      case MessageType.Diff: {
        Y.applyUpdate(this.doc, message.update, this);
        this.#awaitingDiff = false;
        clearTimeout(this.#diffTimer);
        this.#diffTimer = undefined;
        this.#attempt = 0;
        const generation = this.#generation;
        const firstSync = !this.#handshaken;
        this.#enqueueWork(() => this.#flush(message.stateVector, generation, firstSync));
        return;
      }
      case MessageType.Update:
        Y.applyUpdate(this.doc, message.update, this);
        // Missing dependencies mean an update was lost on the way (e.g. a dropped frame on a
        // simulated link): repeat the handshake to fetch it.
        if (!this.#awaitingDiff && this.#hasPendingStructs()) this.#sendHello();
        return;
      case MessageType.Ack: {
        const ref = message.ref;
        this.#acked = Math.max(this.#acked, ref);
        this.#armAckTimer(true);
        this.#enqueueWork(async () => {
          const before = this.#pending.length;
          this.#pending = this.#pending.filter((entry) => entry.id > ref);
          if (this.#pending.length !== before) await this.#queue.removeThrough(ref);
          this.#updateSyncStatus();
        });
        return;
      }
      case MessageType.Awareness:
        applyAwarenessUpdate(this.awareness, message.update, this);
        return;
      case MessageType.Error:
        this.emit('error', [{ code: message.code, message: message.message }]);
        return;
      default:
        throw new ProtocolError(`unexpected message type ${message.type} from relay`);
    }
  }

  /** After a Diff: send whatever the relay is missing and announce our awareness state. */
  async #flush(relayStateVector: Uint8Array, generation: number, firstSync: boolean) {
    if (generation !== this.#generation || !this.#transport) return;
    this.#handshaken = true;
    const missing = Y.encodeStateAsUpdate(this.doc, relayStateVector);
    if (!isEmptyUpdate(missing)) {
      const ref = this.#pending.at(-1)?.id ?? this.#nextId++;
      this.#sendUpdate(ref, missing);
    } else if (this.#pending.length > 0) {
      // The relay already has everything we queued (e.g. the Ack was lost with the connection).
      const last = this.#pending.at(-1)!.id;
      this.#pending = [];
      await this.#queue.removeThrough(last);
    }
    if (firstSync && this.awareness.getLocalState() !== null) {
      // Re-announce with a bumped clock (sent by the awareness listener) so peers that saw us
      // leave accept our state again.
      this.awareness.setLocalState(this.awareness.getLocalState());
    }
    this.#updateSyncStatus();
  }

  #onDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === this) return;
    this.#unsent++;
    this.#updateSyncStatus();
    this.#enqueueWork(async () => {
      this.#unsent--;
      const entry = { id: this.#nextId++, update };
      this.#pending.push(entry);
      if (this.#pending.length > this.#maxQueueEntries) {
        const merged = Y.mergeUpdates(this.#pending.map((queued) => queued.update));
        this.#pending = [{ id: entry.id, update: merged }];
        await this.#queue.replaceAll(this.#pending);
      } else {
        await this.#queue.append(entry);
      }
      if (this.#handshaken && this.#transport) this.#sendUpdate(entry.id, update);
      this.#updateSyncStatus();
    });
  };

  #onAwarenessUpdate = (
    changes: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ): void => {
    if (origin === this || !this.#handshaken) return;
    const changed = [...changes.added, ...changes.updated, ...changes.removed];
    this.#send({
      type: MessageType.Awareness,
      update: encodeAwarenessUpdate(this.awareness, changed),
    });
  };

  #onClose(info: CloseInfo): void {
    this.#transport = undefined;
    this.#opening = false;
    this.#handshaken = false;
    this.#awaitingDiff = false;
    // Unacknowledged updates stay queued and are covered by the next handshake.
    this.#inflight = this.#acked;
    this.#assembler.reset();
    clearTimeout(this.#ackTimer);
    this.#ackTimer = undefined;
    clearInterval(this.#resyncTimer);
    this.#resyncTimer = undefined;
    clearTimeout(this.#diffTimer);
    this.#diffTimer = undefined;
    const remote = [...this.awareness.getStates().keys()].filter(
      (id) => id !== this.awareness.clientID,
    );
    if (remote.length > 0) removeAwarenessStates(this.awareness, remote, this);
    this.#setStatus('offline');
    if (this.#shouldConnect && !this.#destroyed) {
      if (info.code === CLOSE_ACK_TIMEOUT) this.#reportLocal(`relay timed out (${info.reason})`);
      this.#scheduleReconnect();
    }
  }

  #scheduleReconnect(): void {
    if (!this.#shouldConnect || this.#reconnectTimer !== undefined) return;
    const delay = backoffDelay(Math.min(this.#attempt++, 30), this.#backoff);
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (this.#shouldConnect && !this.#transport && !this.#opening) void this.#open();
    }, delay);
  }

  #sendUpdate(ref: number, update: Uint8Array): void {
    this.#send({ type: MessageType.Update, ref, update });
    this.#inflight = Math.max(this.#inflight, ref);
    this.#armAckTimer(false);
  }

  #send(message: Message): void {
    const transport = this.#transport;
    if (!transport) return;
    for (const frame of encodeFrames(message, this.#maxFrameBytes, () => ++this.#transferId)) {
      transport.send(frame);
    }
  }

  /** Keeps a timer running while updates are unacknowledged; `progress` restarts it. */
  #armAckTimer(progress: boolean): void {
    if (progress || this.#inflight <= this.#acked) {
      clearTimeout(this.#ackTimer);
      this.#ackTimer = undefined;
    }
    if (this.#inflight > this.#acked && this.#ackTimer === undefined && this.#ackTimeoutMs > 0) {
      this.#ackTimer = setTimeout(() => {
        this.#ackTimer = undefined;
        this.#transport?.close(CLOSE_ACK_TIMEOUT, 'ack timeout');
      }, this.#ackTimeoutMs);
    }
  }

  #updateSyncStatus(): void {
    if (!this.#handshaken || !this.#transport) return;
    const busy = this.#inflight > this.#acked || this.#awaitingDiff || this.#unsent > 0;
    this.#setStatus(busy ? 'syncing' : 'synced');
  }

  #hasPendingStructs(): boolean {
    return this.doc.store.pendingStructs !== null || this.doc.store.pendingDs !== null;
  }

  #enqueueWork(task: () => Promise<void> | void): void {
    this.#work = this.#work.then(task).catch((error: unknown) => {
      this.#reportLocal('outbound queue operation failed', error);
    });
  }

  #setStatus(status: SyncStatus): void {
    if (this.#status === status) return;
    this.#status = status;
    this.emit('status', [status]);
  }

  #reportLocal(message: string, error?: unknown): void {
    const detail = error === undefined ? '' : `: ${String(error)}`;
    this.emit('error', [{ code: 0, message: `${message}${detail}` }]);
  }
}
