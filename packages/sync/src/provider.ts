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
import { type DocumentCipher, newSenderId, readEnvelope, sha256, toBase64Url } from './e2e.js';
import {
  AckStatus,
  decodeMessage,
  ErrorCode,
  isEmptyUpdate,
  MessageType,
  ProtocolError,
} from './protocol.js';
import type { Message, SealedDiffMessage } from './protocol.js';
import {
  MemoryQueueStore,
  type OutboundQueueStore,
  type QueuedUpdate,
  type QueueKey,
} from './queue.js';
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

/**
 * Why the relay will not let this provider in: `key-required` (the document is end-to-end
 * encrypted and no key was given), `key-rejected` (the key is wrong or was rotated), or
 * `plain-room` (a sealed handshake was refused for a plain document).
 */
export type LockReason = 'key-required' | 'key-rejected' | 'plain-room';

export type SyncProviderEvents = {
  status: (status: SyncStatus) => void;
  error: (error: SyncError) => void;
  locked: (reason: LockReason) => void;
  /**
   * The relay answered a handshake: it accepted this provider (and, for an encrypted document,
   * its key) and the document holds everything it served.
   */
  accepted: () => void;
  /** The number of unacknowledged local updates ({@link SyncProvider.pendingUpdates}) changed. */
  pending: (count: number) => void;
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
  /**
   * Reconnect when an update or a handshake stays unanswered this long. A function is read each
   * time a timer is armed, so the timeout can follow a link whose latency changes.
   */
  ackTimeoutMs?: number | (() => number);
  /** Repeat the state-vector handshake this often while connected (0 = never). */
  resyncIntervalMs?: number;
  /** Merge the outbound queue into one update once it holds more entries than this. */
  maxQueueEntries?: number;
  /**
   * Identifies this provider's entries in a shared queue store (one per tab). Defaults to a
   * random id, so two tabs editing the same document never collide.
   */
  writerId?: string;
  /**
   * Keys of an end-to-end encrypted document. With it the provider speaks the sealed protocol:
   * updates, snapshots and presence states leave the device encrypted, and the relay never sees
   * the key.
   */
  encryption?: DocumentCipher;
  /** Encrypted documents: upload a snapshot once this many updates follow the last one. */
  compactAfterUpdates?: number;
}

/** A rotation the relay refused because the document changed meanwhile; retried. */
class StaleRotation extends Error {
  constructor() {
    super('the document changed during the key rotation');
  }
}

/**
 * The key rotation definitely did not happen: it was never sent, or the relay answered that it
 * did not apply it. The old key stays the document key.
 */
export class RotationRefusedError extends Error {
  override readonly name = 'RotationRefusedError';
}

/**
 * The rotation was sent but its answer never arrived (the connection was lost): the relay may
 * or may not have switched keys. Keep the new key until a connection shows which one works.
 */
export class RotationOutcomeUnknownError extends Error {
  override readonly name = 'RotationOutcomeUnknownError';
}

interface CheckpointIdentity {
  seq: number;
  digest: Uint8Array;
}

interface Rotation {
  ref: number;
  next: DocumentCipher;
  epoch: number;
  uptoSeq: number;
  /** The Rotate message left this provider: from here on, a lost connection leaves it open. */
  sent: boolean;
  resolve: () => void;
  reject: (error: Error) => void;
}

/** A SealedDiff download in progress (it may come in several pages). */
interface Download {
  /** Started from nothing: the relay's whole content is collected to compute what it lacks. */
  full: boolean;
  relayDoc: Y.Doc | undefined;
  /** Rebuilding from the recovery base: its history up to `check`, to verify `check`. */
  history: Y.Doc | undefined;
  check: { seq: number; bytes: Uint8Array } | undefined;
  /** Every envelope of the history up to the check opened. */
  intact: boolean;
  /** The recovery base the relay rebuilt this client from, if it did. */
  baseSeq: number | undefined;
}

/** A client snapshot refused by a relay limit is not retried before this long. */
const SNAPSHOT_RETRY_MS = 15_000;
const ROTATION_TIMEOUT_MS = 15_000;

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
  readonly #ackTimeout: number | (() => number);
  readonly #resyncIntervalMs: number;
  readonly #maxQueueEntries: number;
  readonly #assembler: ChunkAssembler;
  readonly #writer: string;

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

  #pending: PendingEntry[] = [];
  /** Store rows whose removal failed; retried with the next removal. */
  #staleRows: QueueKey[] = [];
  #persistRetry: ReturnType<typeof setTimeout> | undefined;
  #nextId = 1;
  /** Update refs sent on this connection and not acknowledged yet, with the entries each covers. */
  #outstanding = new Map<number, { keys: QueueKey[]; sentAt: number }>();
  #nextRef = 1;
  #queueFailed = false;
  #lastPendingCount = 0;
  /** Local updates seen but not yet through the work queue. */
  #unsent = 0;
  /** Serializes queue writes, flushes and acknowledgements. */
  #work: Promise<void>;

  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #reconnectAt: number | undefined;
  #ackTimer: ReturnType<typeof setTimeout> | undefined;
  #resyncTimer: ReturnType<typeof setInterval> | undefined;
  #diffTimer: ReturnType<typeof setTimeout> | undefined;

  // End-to-end encrypted documents only.
  #cipher: DocumentCipher | undefined;
  /** Key epoch of the room, learnt from the last SealedDiff. */
  #epoch = 0;
  #epochKnown = false;
  /** Every stored update up to this sequence number has been applied (or is our own). */
  #cursor = 0;
  /** Sequence numbers above the cursor already applied, waiting for the gap below them. */
  #seen = new Set<number>();
  /** Highest sequence number the relay is known to hold. */
  #knownSeq = 0;
  #sinceSnapshot = 0;
  readonly #compactAfter: number;
  /** Digests of sealed update envelopes applied or sent by this provider. */
  #replays = new Set<string>();
  #replaysDropped = 0;
  readonly #sender = newSenderId();
  #counter = 0;
  /** Messages of a sealed room are decrypted, and so handled, in order through this chain. */
  #inbound: Promise<void> = Promise.resolve();
  #awarenessOut: Promise<void> = Promise.resolve();
  #helloAfterSeq = 0;
  /** After a full download: the relay's content, to compute exactly what it lacks. */
  #relayDoc: Y.Doc | undefined;
  #download: Download | undefined;
  #snapshotRef: number | undefined;
  /** The base the pending snapshot names. */
  #snapshotBase: CheckpointIdentity = { seq: 0, digest: new Uint8Array() };
  #snapshotDigest = new Uint8Array();
  #compactNotBefore = 0;
  #compactRetry: ReturnType<typeof setTimeout> | undefined;
  /** The relay's recovery base and newest checkpoint, as last learnt. */
  #relayBase: CheckpointIdentity = { seq: 0, digest: new Uint8Array() };
  #relayLatest = 0;
  /** Latest checkpoint this provider verified against the log or uploaded itself. */
  #checkedCheckpoint: CheckpointIdentity | undefined;
  /** The newest checkpoint failed its check: the next snapshot replaces it, keeping the base. */
  #badLatest = false;
  /** The relay refused an update because the room is full: compact, then resend. */
  #quotaBlocked = false;
  /** Sequence numbers whose envelope did not open; the cursor stays below them. */
  #failedSeqs = new Set<number>();
  /** A snapshot that did not open covers everything up to this sequence number. */
  #failedBase = 0;
  #rotation: Rotation | undefined;
  #rotationAbort: AbortController | undefined;
  #locked: LockReason | undefined;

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
    this.#ackTimeout = options.ackTimeoutMs ?? 15_000;
    this.#resyncIntervalMs = options.resyncIntervalMs ?? 0;
    this.#maxQueueEntries = options.maxQueueEntries ?? 100;
    this.#assembler = new ChunkAssembler({ maxMessageBytes: options.maxMessageBytes ?? 64 << 20 });
    this.#writer = options.writerId ?? randomId();
    this.#cipher = options.encryption;
    this.#compactAfter = options.compactAfterUpdates ?? 200;

    this.#work = this.ready = this.#loadQueue();
    doc.on('update', this.#onDocUpdate);
    this.awareness.on('update', this.#onAwarenessUpdate);
    if (options.connect !== false) this.connect();
  }

  get #ackTimeoutMs(): number {
    return typeof this.#ackTimeout === 'function' ? this.#ackTimeout() : this.#ackTimeout;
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

  /**
   * True when the last write to the outbound queue store failed: unacknowledged edits are then
   * held in memory only and would not survive a reload.
   */
  get queueFailed(): boolean {
    return this.#queueFailed;
  }

  /** Whether this provider encrypts end to end. */
  get encrypted(): boolean {
    return this.#cipher !== undefined;
  }

  /** Set once the relay refused the key (or the lack of one); the provider stays offline. */
  get locked(): LockReason | undefined {
    return this.#locked;
  }

  /** Key epoch of an encrypted room, once the relay has answered. */
  get keyEpoch(): number | undefined {
    return this.#cipher && this.#epochKnown ? this.#epoch : undefined;
  }

  /** The keys in use (they change after {@link rotateKey}). */
  get cipher(): DocumentCipher | undefined {
    return this.#cipher;
  }

  /** Encrypted updates skipped because the same sealed envelope was already seen. */
  get replaysDropped(): number {
    return this.#replaysDropped;
  }

  /**
   * Stored envelopes that failed to open. Compaction and rotation wait for those gaps to close.
   */
  get undecryptable(): number {
    return this.#failedSeqs.size + (this.#failedBase > 0 ? 1 : 0);
  }

  /**
   * Replaces the key of an encrypted document with `next`: the relay stores a snapshot encrypted
   * under it and closes every other connection, whose key stops working. Waits until the
   * provider is synced, and retries when the document changes during the attempt. The whole
   * operation ends when the transport closes or its deadline expires.
   *
   * Rejects with {@link RotationRefusedError} when the rotation certainly did not happen, and
   * with {@link RotationOutcomeUnknownError} when it was sent but the answer was lost: then
   * either key may be the document key, and only a new connection tells which.
   */
  async rotateKey(next: DocumentCipher): Promise<void> {
    if (!this.#cipher) throw new RotationRefusedError('this document is not end-to-end encrypted');
    if (!this.#shouldConnect || this.#destroyed || this.#locked) {
      throw new RotationRefusedError('not connected to the relay');
    }
    if (this.#rotationAbort)
      throw new RotationRefusedError('a key rotation is already in progress');

    const controller = new AbortController();
    const { signal } = controller;
    this.#rotationAbort = controller;
    const cancelled = new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const ackTimeout = this.#ackTimeoutMs;
    const timer = setTimeout(
      () => {
        const rotating = this.#rotation !== undefined;
        this.#abortRotation('the key rotation timed out');
        if (rotating) this.#transport?.close(CLOSE_ACK_TIMEOUT, 'rotation timeout');
      },
      ackTimeout > 0 ? ackTimeout : ROTATION_TIMEOUT_MS,
    );
    try {
      await Promise.race([this.#retryRotation(next, signal), cancelled]);
    } finally {
      clearTimeout(timer);
      this.#rotationAbort = undefined;
    }
  }

  async #retryRotation(next: DocumentCipher, signal: AbortSignal): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      await this.#waitForRotationSync(signal);
      signal.throwIfAborted();
      try {
        await this.#rotateOnce(next, signal);
        return;
      } catch (error) {
        if (!(error instanceof StaleRotation)) throw error;
        if (attempt >= 5) {
          throw new RotationRefusedError('the document kept changing during the key rotation');
        }
      }
    }
  }

  #waitForRotationSync(signal: AbortSignal): Promise<void> {
    if (this.synced) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.off('status', onStatus);
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(signal.reason);
      };
      const onStatus = (status: SyncStatus) => {
        if (status !== 'synced') return;
        cleanup();
        resolve();
      };
      this.on('status', onStatus);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  #abortRotation(reason: string): void {
    const controller = this.#rotationAbort;
    if (!controller || controller.signal.aborted) return;
    const rotation = this.#rotation;
    this.#rotation = undefined;
    const error = rotation?.sent
      ? new RotationOutcomeUnknownError(reason)
      : new RotationRefusedError(reason);
    controller.abort(error);
    rotation?.reject(error);
  }

  #rotateOnce(next: DocumentCipher, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.#enqueueWork(async () => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        if (!this.#transport || !this.#handshaken || this.#rotation) {
          reject(new RotationRefusedError('not connected to the relay'));
          return;
        }
        if (this.undecryptable > 0) {
          // The new snapshot would silently drop what could not be read.
          reject(new RotationRefusedError('some stored updates cannot be decrypted with this key'));
          return;
        }
        if (this.#awaitingDiff || this.#outstanding.size > 0 || this.#cursor !== this.#knownSeq) {
          this.#setStatus('syncing');
          reject(new StaleRotation());
          if (!this.#awaitingDiff) this.#sendHello();
          return;
        }
        const generation = this.#generation;
        const uptoSeq = this.#cursor;
        const epoch = this.#epoch + 1;
        const ref = this.#nextRef++;
        // Set before sealing: from here on local updates wait for the new key.
        const rotation: Rotation = {
          ref,
          next,
          epoch,
          uptoSeq,
          sent: false,
          resolve,
          reject,
        };
        this.#rotation = rotation;
        let snapshot: Uint8Array;
        try {
          snapshot = await next.sealSnapshot(epoch, uptoSeq, Y.encodeStateAsUpdate(this.doc));
        } catch (error) {
          if (this.#rotation === rotation) this.#rotation = undefined;
          reject(new RotationRefusedError(`could not encrypt the snapshot: ${String(error)}`));
          return;
        }
        // A lost connection meanwhile already rejected it (as refused: nothing was sent).
        if (this.#rotation !== rotation || generation !== this.#generation) return;
        rotation.sent = true;
        this.#send({
          type: MessageType.Rotate,
          ref,
          epoch,
          verifier: next.verifier,
          uptoSeq,
          snapshot,
        });
      });
    });
  }

  /** When the next reconnect attempt is due (ms since the epoch), while one is scheduled. */
  get reconnectAt(): number | undefined {
    return this.#reconnectTimer === undefined ? undefined : this.#reconnectAt;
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
    if (this.#destroyed || this.#locked) return;
    this.#shouldConnect = true;
    if (!this.#transport && !this.#opening && this.#reconnectTimer === undefined) {
      void this.#open();
    }
  }

  /** Closes the connection and stops reconnecting. Local edits keep queueing. */
  disconnect(): void {
    this.#shouldConnect = false;
    this.#abortRotation('disconnected before the relay confirmed the key rotation');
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
    clearTimeout(this.#persistRetry);
    clearTimeout(this.#compactRetry);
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
      // Entries of other writers (e.g. a tab that closed before its edits were delivered) are
      // adopted: they are applied here and covered by our next handshake, and removed by key
      // only once the relay has acknowledged that handshake.
      this.#pending = entries.map((entry) => ({
        ...entry,
        parts: new Set([keyString(entry)]),
        persisted: true,
      }));
      for (const entry of entries) {
        if (entry.writer === this.#writer) this.#nextId = Math.max(this.#nextId, entry.id + 1);
      }
      this.#emitPending();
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

  /** `pageAfter`: continue a paged SealedDiff download after this sequence number. */
  #sendHello(pageAfter?: number): void {
    this.#awaitingDiff = true;
    // A Hello or Diff lost on the way would otherwise leave the session waiting forever.
    clearTimeout(this.#diffTimer);
    if (this.#ackTimeoutMs > 0) {
      this.#diffTimer = setTimeout(() => {
        this.#diffTimer = undefined;
        this.#transport?.close(CLOSE_ACK_TIMEOUT, 'handshake timeout');
      }, this.#ackTimeoutMs);
    }
    if (this.#cipher) {
      if (pageAfter === undefined) {
        this.#helloAfterSeq = this.#cursor;
        this.#download = undefined;
      }
      this.#send({
        type: MessageType.SealedHello,
        docId: this.docId,
        token: this.#currentToken,
        proof: this.#cipher.proof,
        afterSeq: pageAfter ?? this.#cursor,
      });
      return;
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
      if (!message) return;
      if (!this.#cipher) {
        this.#handle(message);
        return;
      }
    } catch (error) {
      this.#protocolError(error);
      return;
    }
    // Decryption is asynchronous: keep the messages of a sealed room in order.
    const sealed = message;
    const generation = this.#generation;
    this.#inbound = this.#inbound
      .then(() => (generation === this.#generation ? this.#handleSealed(sealed) : undefined))
      .catch((error: unknown) => {
        if (generation === this.#generation) this.#protocolError(error);
      });
  }

  #protocolError(error: unknown): void {
    const code = error instanceof ProtocolError ? error.code : 0;
    this.emit('error', [{ code, message: `invalid message from relay: ${String(error)}` }]);
    this.#transport?.close(CLOSE_PROTOCOL_ERROR, 'protocol error');
  }

  /** A Diff (plain or sealed) arrived: the handshake is complete. */
  #diffArrived(): void {
    this.#awaitingDiff = false;
    clearTimeout(this.#diffTimer);
    this.#diffTimer = undefined;
    this.#attempt = 0;
  }

  #onRelayError(code: number, message: string): void {
    this.emit('error', [{ code, message }]);
    if (code === ErrorCode.KeyRequired) this.#lock('key-required');
    else if (code === ErrorCode.KeyRejected) this.#lock('key-rejected');
    else if (code === ErrorCode.PlainRoom) this.#lock('plain-room');
  }

  #lock(reason: LockReason): void {
    if (this.#locked) return;
    this.#locked = reason;
    this.#abortRotation('the relay closed access during the key rotation');
    // The relay closes the connection next; do not come back with the same key.
    this.#shouldConnect = false;
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    this.emit('locked', [reason]);
  }

  async #handleSealed(message: Message): Promise<void> {
    const cipher = this.#cipher!;
    switch (message.type) {
      case MessageType.SealedDiff: {
        const generation = this.#generation;
        const done = await this.#applySealedDiff(cipher, message);
        if (generation !== this.#generation) return;
        if (!done) {
          // Paged: ask for the rest, after the last entry received.
          this.#sendHello(message.entries.at(-1)?.seq ?? this.#cursor);
          return;
        }
        this.#diffArrived();
        const firstSync = !this.#handshaken;
        this.emit('accepted', []);
        this.#enqueueWork(() => this.#flushSealed(generation, firstSync));
        return;
      }
      case MessageType.Update: {
        if (await this.#applySealedUpdate(cipher, message.update)) this.#markSeq(message.ref);
        else this.#markFailed(message.ref);
        this.#sinceSnapshot++;
        // A gap below an applied sequence number means an update was lost on the way.
        if (!this.#awaitingDiff && this.#hasGap()) this.#sendHello();
        this.#scheduleCompaction();
        return;
      }
      case MessageType.SealedAck: {
        const rotation = this.#rotation;
        if (rotation && message.ref === rotation.ref) {
          this.#finishRotation(rotation, message.status);
          return;
        }
        if (message.ref === this.#snapshotRef) {
          this.#snapshotAnswered(message.status, message.seq);
          return;
        }
        const sent = this.#outstanding.get(message.ref);
        if (message.status !== AckStatus.Stored) {
          // The room is full: the update stays queued until a snapshot frees space.
          if (sent) this.#outstanding.delete(message.ref);
          this.#armAckTimer();
          if (!this.#quotaBlocked) {
            this.#reportLocal(
              'the relay refused an update: the document reached its storage quota',
            );
          }
          this.#quotaBlocked = true;
          this.#scheduleCompaction();
          this.#updateSyncStatus();
          return;
        }
        this.#markSeq(message.seq);
        this.#sinceSnapshot++;
        if (!sent) return;
        this.#outstanding.delete(message.ref);
        this.#armAckTimer();
        this.#enqueueWork(() => this.#forget(sent.keys));
        this.#scheduleCompaction();
        return;
      }
      case MessageType.Awareness: {
        const epoch = this.#openEpoch(undefined);
        const opened = await cipher.openAwareness(epoch, message.update);
        applyAwarenessUpdate(this.awareness, opened.update, this);
        return;
      }
      case MessageType.Error:
        this.#onRelayError(message.code, message.message);
        return;
      default:
        throw new ProtocolError(`unexpected message type ${message.type} in an encrypted room`);
    }
  }

  /** The epoch to open an envelope with: the room's, or before the first Diff the envelope's. */
  #openEpoch(envelope: Uint8Array | undefined): number {
    if (this.#epochKnown || !envelope) return this.#epoch;
    try {
      return readEnvelope(envelope).epoch;
    } catch {
      return this.#epoch;
    }
  }

  /**
   * Applies one page of a SealedDiff; returns whether the download is complete. An envelope that
   * does not open is reported and skipped, and its sequence number is not counted as applied, so
   * no snapshot or rotation is ever made on top of a hole.
   */
  async #applySealedDiff(cipher: DocumentCipher, diff: SealedDiffMessage): Promise<boolean> {
    if (diff.lastSeq < this.#helloAfterSeq) {
      // The relay holds less than we have seen (its storage was reset): start over.
      this.#cursor = 0;
      this.#seen.clear();
      this.#failedSeqs.clear();
      this.#failedBase = 0;
      this.#helloAfterSeq = 0;
      this.#knownSeq = 0;
      this.#checkedCheckpoint = undefined;
      this.#download = undefined;
    }
    this.#epoch = diff.epoch;
    this.#epochKnown = true;
    let download = this.#download;
    if (!download) {
      const full = this.#helloAfterSeq === 0;
      download = {
        full,
        relayDoc: full ? new Y.Doc() : undefined,
        history: undefined,
        check: undefined,
        intact: true,
        baseSeq: undefined,
      };
      this.#download = download;
    }
    const rebuild = diff.snapshot.length > 0 || diff.check.length > 0;
    if (rebuild) {
      // A rebuild from the recovery base (possibly restarted because the relay compacted).
      download.history?.destroy();
      download.history = diff.check.length > 0 ? new Y.Doc() : undefined;
      download.check =
        diff.check.length > 0 ? { seq: diff.checkSeq, bytes: diff.check } : undefined;
      download.intact = true;
      download.baseSeq = diff.snapshotSeq;
    }
    const forDoc: Uint8Array[] = [];
    const forRelay: Uint8Array[] = [];
    const forHistory: Uint8Array[] = [];
    if (diff.snapshot.length > 0) {
      try {
        const plain = await cipher.openSnapshot(diff.epoch, diff.snapshotSeq, diff.snapshot);
        forDoc.push(plain);
        forRelay.push(plain);
        forHistory.push(plain);
        this.#advanceTo(diff.snapshotSeq);
        if (this.#failedBase <= diff.snapshotSeq) this.#failedBase = 0;
        for (const seq of this.#failedSeqs)
          if (seq <= diff.snapshotSeq) this.#failedSeqs.delete(seq);
      } catch {
        this.#reportLocal('could not decrypt the document snapshot');
        this.#failedBase = Math.max(this.#failedBase, diff.snapshotSeq);
        download.intact = false;
      }
      this.#knownSeq = Math.max(this.#knownSeq, diff.snapshotSeq);
    }
    const full = download.full;
    for (const entry of diff.entries) {
      if (entry.seq <= this.#cursor && !full && !download.history) continue;
      try {
        const opened = await cipher.openUpdate(diff.epoch, entry.bytes);
        forRelay.push(opened.update);
        if (download.check && entry.seq <= download.check.seq) forHistory.push(opened.update);
        if (this.#fresh(toBase64Url(await sha256(entry.bytes)))) forDoc.push(opened.update);
        this.#markSeq(entry.seq);
      } catch {
        this.#reportLocal(`could not decrypt stored update ${entry.seq}`);
        if (download.check && entry.seq <= download.check.seq) download.intact = false;
        this.#markFailed(entry.seq);
      }
    }
    this.#knownSeq = Math.max(this.#knownSeq, diff.lastSeq);
    this.#sinceSnapshot = diff.sinceSnapshot;
    if (this.#relayLatest !== diff.checkSeq) this.#badLatest = false;
    this.#relayLatest = diff.checkSeq;
    this.#relayBase = { seq: diff.snapshotSeq, digest: diff.baseDigest };
    if (forDoc.length > 0) this.#applyAll(this.doc, forDoc);
    if (download.relayDoc) for (const update of forRelay) Y.applyUpdate(download.relayDoc, update);
    if (download.history) for (const update of forHistory) Y.applyUpdate(download.history, update);
    if (diff.more) return false;

    // Complete. Check the newest checkpoint against the history it claims to cover.
    this.#download = undefined;
    if (download.check) {
      const verdict = await this.#checkCheckpoint(cipher, diff.epoch, download);
      if (verdict.ok) {
        this.#checkedCheckpoint = {
          seq: download.check.seq,
          digest: await sha256(download.check.bytes),
        };
        this.#badLatest = false;
        // Whatever it holds beyond the log (its author's unsent edits) arrives anyway; applying
        // it now also repairs a recovery base that lost something.
        this.#applyAll(this.doc, [verdict.plain]);
        if (download.relayDoc) Y.applyUpdate(download.relayDoc, verdict.plain);
      } else if (verdict.checked) {
        this.#checkedCheckpoint = undefined;
        this.#badLatest = download.check.seq === this.#relayLatest;
        this.#reportLocal(
          `the snapshot stored for update ${download.check.seq} lacks part of the history it ` +
            'covers; it is not used, and the next snapshot from this browser replaces it',
        );
      }
    } else if (download.baseSeq !== undefined) {
      this.#badLatest = false;
    }
    download.history?.destroy();
    this.#relayDoc?.destroy();
    this.#relayDoc = download.relayDoc;
    return true;
  }

  /**
   * Opens the newest checkpoint and checks that it holds the whole history up to its sequence
   * number (rebuilt from the recovery base). `checked` is false when the history itself was
   * incomplete, so nothing can be said.
   */
  async #checkCheckpoint(
    cipher: DocumentCipher,
    epoch: number,
    download: Download,
  ): Promise<{ ok: true; plain: Uint8Array } | { ok: false; checked: boolean }> {
    const check = download.check!;
    const history = download.history!;
    let plain: Uint8Array;
    try {
      plain = await cipher.openSnapshot(epoch, check.seq, check.bytes);
    } catch {
      return { ok: false, checked: download.intact };
    }
    if (!download.intact) return { ok: false, checked: false };
    const candidate = new Y.Doc();
    try {
      Y.applyUpdate(candidate, plain);
      // Anything of the history the checkpoint lacks would change it.
      const lacks = integrate(candidate, Y.encodeStateAsUpdate(history));
      return lacks ? { ok: false, checked: true } : { ok: true, plain };
    } catch {
      return { ok: false, checked: true };
    } finally {
      candidate.destroy();
    }
  }

  #applyAll(doc: Y.Doc, updates: Uint8Array[]): void {
    Y.transact(
      doc,
      () => {
        for (const update of updates) Y.applyUpdate(doc, update, this);
      },
      this,
    );
  }

  /** Opens and applies one broadcast update; false when it did not open. */
  async #applySealedUpdate(cipher: DocumentCipher, envelope: Uint8Array): Promise<boolean> {
    try {
      const opened = await cipher.openUpdate(this.#openEpoch(envelope), envelope);
      if (this.#fresh(toBase64Url(await sha256(envelope)))) {
        Y.applyUpdate(this.doc, opened.update, this);
      }
      return true;
    } catch {
      this.#reportLocal('could not decrypt an update from the relay');
      return false;
    }
  }

  /** A stored update that did not open: known to exist, but never counted as applied. */
  #markFailed(seq: number): void {
    this.#knownSeq = Math.max(this.#knownSeq, seq);
    if (seq > this.#cursor) this.#failedSeqs.add(seq);
  }

  /** Whether a sequence number between the cursor and the newest applied one never arrived. */
  #hasGap(): boolean {
    if (this.#seen.size === 0) return false;
    const top = Math.max(...this.#seen);
    for (let seq = this.#cursor + 1; seq < top; seq++) {
      if (this.#seen.has(seq) || this.#failedSeqs.has(seq) || seq <= this.#failedBase) continue;
      return true;
    }
    return false;
  }

  /** False for an update already applied or sent this session (a replay). */
  #fresh(key: string): boolean {
    if (this.#replays.has(key)) {
      this.#replaysDropped++;
      return false;
    }
    this.#replays.add(key);
    return true;
  }

  #markSeq(seq: number): void {
    this.#knownSeq = Math.max(this.#knownSeq, seq);
    this.#failedSeqs.delete(seq);
    if (seq <= this.#cursor) return;
    this.#seen.add(seq);
    while (this.#seen.delete(this.#cursor + 1)) this.#cursor++;
  }

  #advanceTo(seq: number): void {
    if (seq <= this.#cursor) return;
    this.#cursor = seq;
    for (const known of this.#seen) if (known <= seq) this.#seen.delete(known);
    while (this.#seen.delete(this.#cursor + 1)) this.#cursor++;
  }

  #finishRotation(rotation: Rotation, status: AckStatus): void {
    this.#rotation = undefined;
    if (status !== AckStatus.Stored) {
      rotation.reject(
        status === AckStatus.Stale
          ? new StaleRotation()
          : new RotationRefusedError('the relay refused the key rotation'),
      );
      // Local edits held back for the new key go out under the old one after all.
      this.#setStatus('syncing');
      if (!this.#awaitingDiff) this.#sendHello();
      return;
    }
    this.#cipher = rotation.next;
    this.#epoch = rotation.epoch;
    this.#cursor = rotation.uptoSeq;
    this.#knownSeq = rotation.uptoSeq;
    this.#seen.clear();
    this.#failedSeqs.clear();
    this.#failedBase = 0;
    this.#sinceSnapshot = 0;
    this.#relayLatest = rotation.uptoSeq;
    this.#checkedCheckpoint = undefined;
    this.#badLatest = false;
    // The next Diff flushes what was held back and announces our presence under the new key.
    this.#handshaken = false;
    this.#setStatus('syncing');
    rotation.resolve();
    this.#sendHello();
  }

  /** After a SealedDiff: send what the relay lacks and announce our presence. */
  async #flushSealed(generation: number, firstSync: boolean): Promise<void> {
    const relayDoc = this.#relayDoc;
    this.#relayDoc = undefined;
    try {
      if (generation !== this.#generation || !this.#transport) return;
      this.#handshaken = true;
      const covered = this.#pending.map(keyOf);
      let missing: Uint8Array | undefined;
      if (relayDoc) {
        // After a full download we know the relay's content: send exactly what it lacks.
        const candidate = Y.encodeStateAsUpdate(this.doc, Y.encodeStateVector(relayDoc));
        if (integrate(relayDoc, candidate)) missing = candidate;
      } else if (this.#pending.length > 0) {
        missing = Y.mergeUpdates(this.#pending.map((entry) => entry.update));
      }
      // Compact first: a room at its storage quota only takes updates once it has room.
      await this.#compact();
      if (missing && !isEmptyUpdate(missing)) {
        await this.#sendSealedUpdate(missing, covered);
      } else if (covered.length > 0) {
        await this.#forget(covered);
      }
      if (firstSync && this.awareness.getLocalState() !== null) {
        this.awareness.setLocalState(this.awareness.getLocalState());
      }
      this.#updateSyncStatus();
    } finally {
      relayDoc?.destroy();
    }
  }

  async #sendSealedUpdate(update: Uint8Array, covered: QueueKey[]): Promise<void> {
    const cipher = this.#cipher!;
    if (!this.#transport || this.#rotation) return;
    const generation = this.#generation;
    const counter = ++this.#counter;
    const envelope = await cipher.sealUpdate(this.#epoch, this.#sender, counter, update);
    const digest = toBase64Url(await sha256(envelope));
    if (generation !== this.#generation || !this.#transport || this.#rotation) return;
    this.#replays.add(digest);
    const ref = this.#nextRef++;
    this.#outstanding.set(ref, { keys: covered, sentAt: Date.now() });
    this.#send({ type: MessageType.Update, ref, update: envelope });
    this.#armAckTimer();
  }

  get #compactionDue(): boolean {
    return this.#sinceSnapshot >= this.#compactAfter || this.#badLatest || this.#quotaBlocked;
  }

  #scheduleCompaction(): void {
    if (this.#compactionDue && this.#snapshotRef === undefined) {
      this.#enqueueWork(() => this.#compact());
    }
  }

  /**
   * Client-side compaction: the relay cannot read the document, so a caught-up client uploads
   * an encrypted snapshot covering everything stored. It names the checkpoint its document was
   * checked against as the base, falling back to the recovery base when necessary.
   * The relay keeps that base and the log after it, so one bad snapshot never loses history.
   * Nothing is uploaded while any stored update failed to open.
   */
  async #compact(): Promise<void> {
    const cipher = this.#cipher;
    if (!cipher || !this.#transport || !this.#handshaken || this.#rotation) return;
    if (this.#awaitingDiff || this.#snapshotRef !== undefined || !this.#compactionDue) return;
    if (Date.now() < this.#compactNotBefore) return;
    if (this.#cursor === 0 || this.#cursor !== this.#knownSeq || this.undecryptable > 0) return;
    const checked = this.#checkedCheckpoint;
    const base = checked && checked.seq === this.#relayLatest ? checked : this.#relayBase;
    if (this.#cursor <= base.seq) return;
    const generation = this.#generation;
    const uptoSeq = this.#cursor;
    const ref = this.#nextRef++;
    this.#snapshotRef = ref;
    this.#snapshotBase = base;
    const snapshot = await cipher.sealSnapshot(
      this.#epoch,
      uptoSeq,
      Y.encodeStateAsUpdate(this.doc),
    );
    const digest = await sha256(snapshot);
    if (generation !== this.#generation || this.#snapshotRef !== ref) return;
    this.#snapshotDigest = digest;
    this.#send({
      type: MessageType.SealedSnapshot,
      ref,
      uptoSeq,
      baseSeq: base.seq,
      baseDigest: base.digest,
      snapshot,
    });
  }

  #snapshotAnswered(status: AckStatus, seq: number): void {
    this.#snapshotRef = undefined;
    if (status === AckStatus.Stored) {
      this.#relayBase = this.#snapshotBase;
      this.#relayLatest = seq;
      this.#checkedCheckpoint = { seq, digest: this.#snapshotDigest };
      this.#badLatest = false;
      this.#sinceSnapshot = Math.max(0, this.#knownSeq - seq);
      if (this.#quotaBlocked) {
        // Space was freed: hand the relay what it refused.
        this.#quotaBlocked = false;
        if (!this.#awaitingDiff) this.#sendHello();
      }
      return;
    }
    this.#compactNotBefore = Date.now() + SNAPSHOT_RETRY_MS;
    clearTimeout(this.#compactRetry);
    this.#compactRetry = setTimeout(() => this.#scheduleCompaction(), SNAPSHOT_RETRY_MS);
    if (status === AckStatus.Stale) {
      this.#checkedCheckpoint = undefined;
      if (!this.#awaitingDiff) this.#sendHello();
    }
  }

  #handle(message: Message): void {
    switch (message.type) {
      case MessageType.Diff: {
        Y.applyUpdate(this.doc, message.update, this);
        this.#diffArrived();
        this.emit('accepted', []);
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
        // Acks are per update, never cumulative: on a lossy link update 1 may be lost while
        // update 2 is acknowledged, and update 1 must stay queued.
        const sent = this.#outstanding.get(message.ref);
        if (!sent) return;
        this.#outstanding.delete(message.ref);
        this.#armAckTimer();
        this.#enqueueWork(() => this.#forget(sent.keys));
        return;
      }
      case MessageType.Awareness:
        applyAwarenessUpdate(this.awareness, message.update, this);
        return;
      case MessageType.Error:
        this.#onRelayError(message.code, message.message);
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
    // Everything queued so far is in the document, so `missing` covers all of it.
    const covered = this.#pending.map(keyOf);
    // `missing` always carries the whole delete set. On a periodic re-handshake with nothing
    // queued, every local deletion has already been acknowledged and every other one came from
    // the relay, so unless there are insertions the relay lacks there is nothing to send.
    const redundant =
      !firstSync && covered.length === 0 && Y.parseUpdateMeta(missing).to.size === 0;
    if (redundant) {
      // Nothing to deliver.
    } else if (!isEmptyUpdate(missing)) {
      this.#sendUpdate(missing, covered);
    } else if (covered.length > 0) {
      // The relay already has everything we queued (e.g. the Ack was lost with the connection).
      await this.#forget(covered);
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
      const key = { writer: this.#writer, id: this.#nextId++ };
      this.#pending.push({ ...key, update, parts: new Set([keyString(key)]), persisted: false });
      await this.#persist();
      if (this.#handshaken && this.#transport) {
        if (this.#cipher) await this.#sendSealedUpdate(update, [key]);
        else this.#sendUpdate(update, [key]);
      }
      this.#updateSyncStatus();
      this.#emitPending();
    });
  };

  /**
   * Writes queued entries that are not in the store yet, merging the queue into one entry once it
   * grows too long. On failure the entries stay in memory (and are still sent), `queueFailed` is
   * set, and the write is retried a little later.
   */
  async #persist(): Promise<void> {
    clearTimeout(this.#persistRetry);
    this.#persistRetry = undefined;
    try {
      if (this.#pending.length > this.#maxQueueEntries) {
        // Merge everything (ours and adopted entries) into one row under a fresh id of ours. It
        // remembers which updates it contains and leaves the queue only when all of them, or the
        // row itself, are acknowledged.
        const key = { writer: this.#writer, id: this.#nextId++ };
        const parts = new Set<string>();
        for (const entry of this.#pending) for (const part of entry.parts) parts.add(part);
        const merged: PendingEntry = {
          ...key,
          update: Y.mergeUpdates(this.#pending.map((entry) => entry.update)),
          parts,
          persisted: false,
        };
        await this.#queue.replace(this.#pending.map(keyOf), rowOf(merged));
        merged.persisted = true;
        this.#pending = [merged];
      } else {
        for (const entry of this.#pending) {
          if (entry.persisted) continue;
          await this.#queue.append(rowOf(entry));
          entry.persisted = true;
        }
      }
      this.#queueFailed = false;
    } catch (error) {
      this.#queueFailed = true;
      this.#reportLocal('could not persist a local update', error);
      if (!this.#destroyed) {
        this.#persistRetry = setTimeout(() => this.#enqueueWork(() => this.#persist()), 2_000);
      }
    }
  }

  #onAwarenessUpdate = (
    changes: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ): void => {
    if (origin === this || !this.#handshaken) return;
    const changed = [...changes.added, ...changes.updated, ...changes.removed];
    const update = encodeAwarenessUpdate(this.awareness, changed);
    const cipher = this.#cipher;
    if (!cipher) {
      this.#send({ type: MessageType.Awareness, update });
      return;
    }
    // Sealed in order, each state bound to its client id and clock.
    const generation = this.#generation;
    const epoch = this.#epoch;
    this.#awarenessOut = this.#awarenessOut
      .then(async () => {
        const sealed = await cipher.sealAwareness(epoch, update);
        if (generation === this.#generation && epoch === this.#epoch) {
          this.#send({ type: MessageType.Awareness, update: sealed });
        }
      })
      .catch((error: unknown) => this.#reportLocal('could not encrypt presence', error));
  };

  #onClose(info: CloseInfo): void {
    // Messages of this connection still waiting to be decrypted are dropped.
    if (this.#cipher) this.#generation++;
    this.#abortRotation('the connection was lost before the relay confirmed the key rotation');
    this.#snapshotRef = undefined;
    this.#relayDoc?.destroy();
    this.#relayDoc = undefined;
    this.#download?.relayDoc?.destroy();
    this.#download?.history?.destroy();
    this.#download = undefined;
    this.#transport = undefined;
    this.#opening = false;
    this.#handshaken = false;
    this.#awaitingDiff = false;
    // Unacknowledged updates stay queued and are covered by the next handshake.
    this.#outstanding.clear();
    this.#assembler.reset();
    clearTimeout(this.#ackTimer);
    this.#ackTimer = undefined;
    clearInterval(this.#resyncTimer);
    this.#resyncTimer = undefined;
    clearTimeout(this.#diffTimer);
    this.#diffTimer = undefined;
    const own = this.awareness.clientID;
    const remote = [...this.awareness.getStates().keys()].filter((id) => id !== own);
    if (remote.length > 0) removeAwarenessStates(this.awareness, remote, this);
    // Forget every remote clock too, including those of clients removed earlier: after
    // reconnecting, the relay sends the room's current states, whose clocks may be the ones seen
    // before (or lower, after the relay forgot a client), and those must be accepted again.
    for (const id of [...this.awareness.meta.keys()]) {
      if (id !== own) this.awareness.meta.delete(id);
    }
    this.#setStatus('offline');
    if (this.#shouldConnect && !this.#destroyed) {
      if (info.code === CLOSE_ACK_TIMEOUT) this.#reportLocal(`relay timed out (${info.reason})`);
      this.#scheduleReconnect();
    }
  }

  #scheduleReconnect(): void {
    if (!this.#shouldConnect || this.#reconnectTimer !== undefined) return;
    const delay = backoffDelay(Math.min(this.#attempt++, 30), this.#backoff);
    this.#reconnectAt = Date.now() + delay;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (this.#shouldConnect && !this.#transport && !this.#opening) void this.#open();
    }, delay);
  }

  #sendUpdate(update: Uint8Array, covered: QueueKey[]): void {
    const ref = this.#nextRef++;
    this.#outstanding.set(ref, { keys: covered, sentAt: Date.now() });
    this.#send({ type: MessageType.Update, ref, update });
    this.#armAckTimer();
  }

  /**
   * Drops acknowledged entries from memory and from the store. An entry goes when its own key was
   * acknowledged, or when every update merged into it was.
   */
  async #forget(keys: QueueKey[]): Promise<void> {
    const acked = new Set(keys.map(keyString));
    const rows = [...this.#staleRows];
    this.#pending = this.#pending.filter((entry) => {
      if (!acked.has(keyString(entry))) {
        for (const key of acked) entry.parts.delete(key);
        if (entry.parts.size > 0) return true;
      }
      if (entry.persisted) rows.push(keyOf(entry));
      return false;
    });
    try {
      if (rows.length > 0) await this.#queue.remove(rows);
      this.#staleRows = [];
    } catch (error) {
      // The edits are on the relay; only the cleanup failed. Retry with the next removal.
      this.#staleRows = rows;
      this.#reportLocal('could not remove acknowledged updates from the queue', error);
    } finally {
      this.#updateSyncStatus();
    }
  }

  #send(message: Message): void {
    const transport = this.#transport;
    if (!transport) return;
    for (const frame of encodeFrames(message, this.#maxFrameBytes, () => ++this.#transferId)) {
      transport.send(frame);
    }
  }

  /**
   * Watches the oldest unacknowledged update: if it waits longer than the timeout, the
   * connection is assumed broken and replaced. Acks for newer updates do not reset the clock, so
   * one lost update cannot hide behind a stream of acknowledged ones.
   */
  #armAckTimer(): void {
    if (this.#outstanding.size === 0 || this.#ackTimeoutMs <= 0) {
      clearTimeout(this.#ackTimer);
      this.#ackTimer = undefined;
      return;
    }
    if (this.#ackTimer !== undefined) return;
    const oldest = Math.min(...[...this.#outstanding.values()].map((sent) => sent.sentAt));
    const delay = Math.max(0, oldest + this.#ackTimeoutMs - Date.now());
    this.#ackTimer = setTimeout(() => {
      this.#ackTimer = undefined;
      const now = Date.now();
      const expired = [...this.#outstanding.values()].some(
        (sent) => now - sent.sentAt >= this.#ackTimeoutMs,
      );
      if (expired) this.#transport?.close(CLOSE_ACK_TIMEOUT, 'ack timeout');
      else this.#armAckTimer();
    }, delay);
  }

  #emitPending(): void {
    if (this.#pending.length === this.#lastPendingCount) return;
    this.#lastPendingCount = this.#pending.length;
    this.emit('pending', [this.#pending.length]);
  }

  #updateSyncStatus(): void {
    this.#emitPending();
    if (!this.#handshaken || !this.#transport) return;
    // A periodic re-handshake only checks for anything missed; while it is out the session is
    // still synced, unless the document is waiting for updates it knows it lacks.
    const handshaking =
      this.#awaitingDiff && (this.#rotationAbort !== undefined || this.#hasPendingStructs());
    // Updates the relay refused for lack of room are still waiting to be stored.
    const busy =
      this.#outstanding.size > 0 || handshaking || this.#unsent > 0 || this.#quotaBlocked;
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

/** A queue entry as the provider tracks it in memory. */
interface PendingEntry extends QueuedUpdate {
  /** Keys of the local updates this entry contains (itself, or everything merged into it). */
  parts: Set<string>;
  /** Whether the entry is in the queue store. */
  persisted: boolean;
}

const keyOf = ({ writer, id }: QueueKey): QueueKey => ({ writer, id });
const rowOf = ({ writer, id, update }: QueuedUpdate): QueuedUpdate => ({ writer, id, update });
const keyString = ({ writer, id }: QueueKey) => `${writer}\u0000${id}`;

/** Applies an update and reports whether it changed the document. */
function integrate(doc: Y.Doc, update: Uint8Array): boolean {
  let changed = false;
  const listener = () => (changed = true);
  doc.on('update', listener);
  try {
    Y.applyUpdate(doc, update);
  } finally {
    doc.off('update', listener);
  }
  return changed;
}

function randomId(): string {
  const crypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  return crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36)}`;
}
