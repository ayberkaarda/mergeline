import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { ChunkAssembler, encodeFrames } from './chunking.js';
import {
  constantTimeEqual,
  PROOF_BYTES,
  proofVerifier,
  readEnvelope,
  SealedKind,
  sealedAwarenessEnvelope,
  type EnvelopeHeader,
} from './e2e.js';
import {
  AckStatus,
  decodeMessage,
  ErrorCode,
  isEmptyUpdate,
  MessageType,
  ProtocolError,
} from './protocol.js';
import type { Message, SealedDiffMessage, SealedEntry } from './protocol.js';

/**
 * Room host: the relay side of the sync protocol, independent of any network or database. The
 * relay feeds it WebSocket frames; the lab page can run it in memory.
 *
 * Invariants:
 * - A room's document holds committed state only: an update is applied after the log accepted
 *   it, so Diffs, state vectors and duplicate checks never reflect anything that could still be
 *   lost.
 * - Updates to one room are processed one at a time (`room.lock`), so a duplicate is checked
 *   against the result of the append before it, not against an append still in flight.
 * - Eviction and compaction of a room finish before the same document is hydrated again.
 * - One host owns a document's log: compaction trusts that the room saw every append. Run a
 *   single relay per database (see docs/adr/0003-single-relay-instance.md).
 */

/** Persistence the room host needs. The relay's SQL storage satisfies it structurally. */
export interface UpdateLog {
  /** Appends an update and returns its per-document sequence number (starting at 1). */
  appendUpdate(docId: string, bytes: Uint8Array, clientId: string): Promise<number>;
  readUpdates(
    docId: string,
    afterSeq: number,
    options?: { limit?: number; maxBytes?: number },
  ): Promise<{ updates: Array<{ seq: number; bytes: Uint8Array }>; hasMore: boolean }>;
  latestSnapshot(docId: string): Promise<{ uptoSeq: number; bytes: Uint8Array } | undefined>;
  /** Stores a snapshot and drops older ones. */
  putSnapshot(docId: string, uptoSeq: number, bytes: Uint8Array): Promise<void>;
  pruneUpdates(docId: string, uptoSeq: number): Promise<number>;
  /**
   * Key record of an end-to-end encrypted document, `undefined` for a plain one. Without the
   * three key methods the host refuses encrypted documents.
   */
  roomKey?(docId: string): Promise<RoomKey | undefined>;
  /**
   * Records `verifier` as the key of `docId` at epoch 0, but only while the document has no key
   * and no stored data. Returns whether it did.
   */
  claimRoomKey?(docId: string, verifier: Uint8Array): Promise<boolean>;
  /**
   * In one transaction: replaces the key (only if it is still at `fromEpoch`), stores the
   * snapshot as the new recovery base, deletes older snapshots and the updates it covers.
   * Returns whether it did.
   */
  rotateRoomKey?(docId: string, rotation: KeyRotation): Promise<boolean>;
  /** The snapshot stored for exactly `uptoSeq`, if any (encrypted documents' recovery base). */
  snapshotAt?(
    docId: string,
    uptoSeq: number,
  ): Promise<{ uptoSeq: number; bytes: Uint8Array } | undefined>;
  /**
   * In one transaction, and only while the key is at `checkpoint.epoch`: stores the snapshot,
   * makes `baseSeq` the recovery base, deletes every other snapshot and the updates up to the
   * base. Returns whether it did.
   */
  putSealedSnapshot?(docId: string, checkpoint: SealedCheckpoint): Promise<boolean>;
}

/** What the relay knows about an encrypted document's key: never the key itself. */
export interface RoomKey {
  /** Bumped by every rotation. */
  epoch: number;
  /** SHA-256 of the access proof derived from the document secret. */
  verifier: Uint8Array;
  /**
   * The recovery base: the oldest checkpoint kept (0 = the start of the log). Every update after
   * it is kept, so the document can be rebuilt without trusting any newer snapshot.
   */
  baseSeq: number;
}

/** A client snapshot of an encrypted document, as the relay stores it. */
export interface SealedCheckpoint {
  epoch: number;
  /** The checkpoint kept as the recovery base. */
  baseSeq: number;
  uptoSeq: number;
  snapshot: Uint8Array;
}

export interface KeyRotation {
  fromEpoch: number;
  epoch: number;
  verifier: Uint8Array;
  /** The snapshot (encrypted under the new key) covers every update up to this one. */
  uptoSeq: number;
  snapshot: Uint8Array;
}

/** The host's view of one connection. */
export interface PeerSocket {
  /**
   * Hands a frame to the connection. Returning `false` means the frame was not taken (e.g. the
   * connection is closing or was dropped as too slow); any other return value counts as sent.
   */
  send(frame: Uint8Array): boolean | void;
  close(code: number, reason: string): void;
  /** Bytes queued for sending, used to pace large Diffs. */
  bufferedAmount?(): number;
  /** Stops reading from the connection (backpressure); `resume` starts again. */
  pause?(): void;
  resume?(): void;
}

/** What the host gives back for a connection: feed it frames, tell it when the socket closed. */
export interface PeerHandle {
  receive(frame: Uint8Array): void;
  closed(): void;
}

export type HostLogger = (level: 'info' | 'warn', msg: string, fields?: object) => void;

/**
 * Hooks for metrics and tracing. The host reports what happened; the relay turns it into
 * OpenTelemetry instruments. Every hook is optional and must not throw.
 */
export interface HostObserver {
  /** A Hello was answered: `ms` from receiving the Hello to handing the whole Diff to the socket. */
  handshake?(event: { docId: string; ms: number; diffBytes: number; rejoin: boolean }): void;
  /**
   * A client update was committed and broadcast; `recipients` counts the other members whose
   * socket took it.
   */
  updateCommitted?(event: { docId: string; bytes: number; recipients: number }): void;
  /** An update that changed nothing was acknowledged without being stored. */
  updateDuplicate?(event: { docId: string; bytes: number }): void;
  /** One append to the update log finished (or failed). */
  append?(event: { docId: string; ms: number; ok: boolean }): void;
  /** A room was hydrated from storage. */
  roomLoaded?(event: { docId: string; ms: number; bytes: number; updates: number }): void;
  /**
   * A room was compacted on eviction. `bytesBefore` is the previous snapshot plus the updates it
   * replaced, `bytesAfter` the new snapshot.
   */
  compaction?(event: {
    docId: string;
    ms: number;
    ok: boolean;
    pruned: number;
    bytesBefore: number;
    bytesAfter: number;
  }): void;
  /** A message or connection was refused; `reason` is a snake_case error name. */
  rejected?(reason: string): void;
  /** Runs `work` inside a trace span. Without it the work simply runs. */
  span?<T>(name: string, attributes: SpanAttributes, work: () => Promise<T>): Promise<T>;
}

export type SpanAttributes = Record<string, string | number | boolean>;

const ERROR_NAMES = new Map<number, string>(
  Object.entries(ErrorCode).map(([name, code]) => [
    code,
    name.replace(/[A-Z]/g, (c, i: number) => (i === 0 ? c.toLowerCase() : `_${c.toLowerCase()}`)),
  ]),
);

/** snake_case name of an error code, e.g. `bad_message`, used as a metric label. */
export const errorName = (code: ErrorCode): string => ERROR_NAMES.get(code) ?? `code_${code}`;

/**
 * Result of checking a room token: `false` to refuse, `true` for a session without expiry, or the
 * time (ms since the epoch) at which the session must end unless a new Hello renews it.
 */
export type Authorization = boolean | { expiresAt: number };

export interface RoomHostOptions {
  log: UpdateLog;
  /** Checks the room token of every Hello. Without it every Hello is accepted. */
  authorize?: (docId: string, token: string) => Authorization | Promise<Authorization>;
  /** Largest frame sent to a peer; larger messages are chunked. */
  maxFrameBytes?: number;
  /** Largest inbound message after reassembling chunks. */
  maxMessageBytes?: number;
  /** A connection that has not sent Hello after this long is closed. */
  helloTimeoutMs?: number;
  /** An empty room is evicted from memory after this long. */
  idleRoomMs?: number;
  /** Rooms that may be resident at once; joins beyond it are refused as overloaded. */
  maxRooms?: number;
  /** Inbound messages a peer may have waiting for processing before it is disconnected. */
  maxQueuedMessages?: number;
  /** Inbound bytes a peer may have waiting for processing before it is disconnected. */
  maxQueuedBytes?: number;
  /** Above this many waiting bytes the host stops reading from the peer until it catches up. */
  pauseQueuedBytes?: number;
  /** Awareness client ids one connection may own (and speak for in one message). */
  maxAwarenessClients?: number;
  /** Largest awareness state a client may send, in bytes of its JSON. */
  maxAwarenessStateBytes?: number;
  /** Awareness messages a connection may send back to back before it is throttled. */
  awarenessBurst?: number;
  /**
   * Awareness messages per second a connection may sustain. Faster ones are held back and
   * coalesced: the latest state per client id is applied once the budget allows.
   */
  awarenessPerSecond?: number;
  /** How long the clock of a removed awareness client is remembered (to refuse replays). */
  awarenessRetentionMs?: number;
  /** Removed awareness clients a room remembers at most; the oldest are forgotten first. */
  maxRetainedAwareness?: number;
  /**
   * Bytes of updates a room may hold back while their dependencies are missing. An update that
   * would push past it is refused instead of being stored.
   */
  maxPendingBytes?: number;
  /** Large Diffs are sent frame by frame while the socket buffers less than this. */
  paceBytes?: number;
  /** On eviction, compact the log into a snapshot once this many updates follow the last one. */
  compactAfterUpdates?: number;
  /**
   * Encrypted rooms: bytes of stored ciphertext (checkpoints and updates) a room may hold.
   * Updates beyond it are refused until a client snapshot frees space.
   */
  maxSealedRoomBytes?: number;
  /** Encrypted rooms: entries of one SealedDiff page, in bytes (the first entry always fits). */
  sealedPageBytes?: number;
  /** Encrypted rooms: a client snapshot must cover at least this many updates past its base. */
  minSnapshotUpdates?: number;
  /** Encrypted rooms: at least this long between two stored client snapshots. */
  minSnapshotIntervalMs?: number;
  /**
   * Encrypted rooms: snapshot bytes a room may store per hour (a token bucket that starts full),
   * so a client cannot make the relay rewrite a large document over and over.
   */
  snapshotBytesPerHour?: number;
  logger?: HostLogger;
  observer?: HostObserver;
}

/** WebSocket close code used for protocol errors: 4000 + {@link ErrorCode}. */
export const closeCodeFor = (code: ErrorCode): number => 4000 + code;

/** Longest delay `setTimeout` accepts. */
const MAX_TIMER_MS = 2 ** 31 - 1;

class HostError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

interface Checkpoint {
  uptoSeq: number;
  bytes: Uint8Array;
}

/**
 * The relay's view of an end-to-end encrypted room: ciphertext it stores but cannot read. It
 * keeps a recovery base (the older checkpoint) and every update after it, plus the newest
 * checkpoint. Late joiners rebuild from the base and the updates, never from a snapshot the
 * relay cannot check, and check the newest checkpoint against them before compacting on it.
 */
interface SealedState {
  epoch: number;
  verifier: Uint8Array;
  baseSeq: number;
  /** The snapshot at `baseSeq`; undefined when the base is the start of the log. */
  base: Checkpoint | undefined;
  /** The newest checkpoint, when newer than the base. */
  latest: Checkpoint | undefined;
  /** Every stored update after the base, in sequence order. */
  entries: SealedEntry[];
  /** When the last client snapshot was stored (`performance.now()`), for the rate limit. */
  snapshotAt: number;
  /** Snapshot bytes the room may still store before its budget refills. */
  snapshotBudget: number;
  budgetAt: number;
}

interface Room {
  docId: string;
  /** Set for an end-to-end encrypted room; `doc` then stays empty. */
  sealed: SealedState | undefined;
  doc: Y.Doc;
  awareness: Awareness;
  members: Set<Peer>;
  /** Which connection owns each awareness client id. */
  awarenessOwners: Map<number, Peer>;
  /**
   * Announcements for a client id another connection still owns, typically a client that
   * reconnected while the relay still holds its previous (half-open) connection. Applied when
   * the id is released: the old connection closes, withdraws the state, or its state times out.
   */
  pendingClaims: Map<number, { peer: Peer; entry: AwarenessEntry }>;
  lastSeq: number;
  sinceSnapshot: number;
  /** Bytes of the snapshot plus every update after it: what a compaction replaces. */
  storedBytes: number;
  /**
   * Copy of `doc` that every incoming update is integrated into first. An update that fails to
   * integrate there never reaches the log; one that changes nothing there is a duplicate.
   */
  staging: Y.Doc;
  /** Tail of the room's serialized mutations. */
  lock: Promise<void>;
  evictTimer: ReturnType<typeof setTimeout> | undefined;
  failed: boolean;
}

type ResolvedOptions = Required<Omit<RoomHostOptions, 'authorize' | 'logger' | 'observer'>> &
  Pick<RoomHostOptions, 'authorize'>;

export class RoomHost {
  readonly #options: ResolvedOptions;
  readonly #logger: HostLogger;
  readonly #observer: HostObserver;
  readonly #rooms = new Map<string, Promise<Room>>();
  /** The loaded room behind each settled entry of `#rooms`. */
  readonly #loaded = new Map<string, Room>();
  readonly #peers = new Set<Peer>();
  /** Evictions (with their compaction) in progress, by document. */
  readonly #evictions = new Map<string, Promise<void>>();

  constructor(options: RoomHostOptions) {
    const maxMessageBytes = options.maxMessageBytes ?? 32 * 1024 * 1024;
    this.#options = {
      maxFrameBytes: 256 * 1024,
      maxMessageBytes,
      helloTimeoutMs: 10_000,
      idleRoomMs: 30_000,
      maxRooms: 1_000,
      maxQueuedMessages: 64,
      maxQueuedBytes: 2 * maxMessageBytes,
      pauseQueuedBytes: 8 * 1024 * 1024,
      maxAwarenessClients: 4,
      maxAwarenessStateBytes: 4 * 1024,
      awarenessBurst: 30,
      awarenessPerSecond: 15,
      awarenessRetentionMs: 60_000,
      maxRetainedAwareness: 256,
      maxPendingBytes: 4 * 1024 * 1024,
      paceBytes: 1024 * 1024,
      compactAfterUpdates: 200,
      maxSealedRoomBytes: 256 * 1024 * 1024,
      sealedPageBytes: 4 * 1024 * 1024,
      minSnapshotUpdates: 50,
      minSnapshotIntervalMs: 10_000,
      snapshotBytesPerHour: 512 * 1024 * 1024,
      ...options,
    };
    this.#logger = options.logger ?? (() => undefined);
    this.#observer = options.observer ?? {};
  }

  get roomCount(): number {
    return this.#rooms.size;
  }

  get peerCount(): number {
    return this.#peers.size;
  }

  /** Registers a connection for `docId` (from the URL); it must send Hello for the same doc. */
  accept(docId: string, socket: PeerSocket, peerId: string): PeerHandle {
    const peer = new Peer(this, docId, socket, peerId);
    this.#peers.add(peer);
    return {
      receive: (frame) => peer.receive(frame),
      closed: () => peer.closed(),
    };
  }

  /** Closes every connection and evicts every room (compacting where due). */
  async close(): Promise<void> {
    for (const peer of this.#peers) peer.socket.close(1001, 'relay shutting down');
    for (const peer of [...this.#peers]) peer.closed();
    const rooms = await Promise.allSettled(this.#rooms.values());
    for (const result of rooms) {
      if (result.status === 'fulfilled') this.#evict(result.value);
    }
    await Promise.all(this.#evictions.values());
  }

  /** @internal */
  get options(): ResolvedOptions {
    return this.#options;
  }

  /** @internal */
  get logger(): HostLogger {
    return this.#logger;
  }

  /** @internal */
  get observer(): HostObserver {
    return this.#observer;
  }

  /** @internal Runs `work` in a trace span when the observer traces. */
  span<T>(name: string, attributes: SpanAttributes, work: () => Promise<T>): Promise<T> {
    return this.#observer.span ? this.#observer.span(name, attributes, work) : work();
  }

  /** @internal */
  forget(peer: Peer): void {
    this.#peers.delete(peer);
  }

  /** @internal Returns the room, hydrating it from the log on first use. */
  room(docId: string): Promise<Room> {
    let room = this.#rooms.get(docId);
    if (room) return room;
    if (this.#rooms.size >= this.#options.maxRooms) {
      return Promise.reject(new HostError(ErrorCode.Overloaded, 'too many open documents'));
    }
    // A document that is still being evicted is reopened only after its compaction finished, so
    // the new room never reads a snapshot and log that are halfway through being rewritten.
    const eviction = this.#evictions.get(docId) ?? Promise.resolve();
    room = eviction.then(() =>
      this.span('room.load', { 'mergeline.doc_id': docId }, () => this.#hydrate(docId)),
    );
    this.#rooms.set(docId, room);
    room.then(
      // Nobody may be left to join (the peer that asked hung up during hydration): make sure
      // the room is evicted again instead of staying resident forever. A join cancels this.
      (loaded) => {
        this.#loaded.set(docId, loaded);
        this.#scheduleEviction(loaded);
      },
      () => {
        if (this.#rooms.get(docId) === room) this.#rooms.delete(docId);
      },
    );
    return room;
  }

  async #hydrate(docId: string): Promise<Room> {
    const { log } = this.#options;
    const started = performance.now();
    const doc = new Y.Doc({ gc: true });
    const room: Room = {
      docId,
      sealed: undefined,
      doc,
      awareness: new Awareness(doc),
      members: new Set(),
      awarenessOwners: new Map(),
      pendingClaims: new Map(),
      lastSeq: 0,
      sinceSnapshot: 0,
      storedBytes: 0,
      staging: new Y.Doc(),
      lock: Promise.resolve(),
      evictTimer: undefined,
      failed: false,
    };
    room.awareness.setLocalState(null);
    room.awareness.on('update', (changes: AwarenessChanges, origin: unknown) =>
      this.#onAwareness(room, changes, origin),
    );
    try {
      const key = await log.roomKey?.(docId);
      if (key) {
        await this.#hydrateSealed(room, key);
        this.#observer.roomLoaded?.({
          docId,
          ms: performance.now() - started,
          bytes: room.storedBytes,
          updates: room.sinceSnapshot,
        });
        return room;
      }
      const snapshot = await log.latestSnapshot(docId);
      if (snapshot) {
        Y.applyUpdate(doc, snapshot.bytes);
        room.lastSeq = snapshot.uptoSeq;
        room.storedBytes = snapshot.bytes.length;
      }
      for (;;) {
        const page = await log.readUpdates(docId, room.lastSeq);
        for (const { seq, bytes } of page.updates) {
          // An unreadable record fails the load instead of being skipped: skipping it would let
          // the next compaction delete it for good. The log stays intact for recovery.
          try {
            Y.applyUpdate(doc, bytes);
          } catch (error) {
            throw new Error(`stored update ${seq} of ${docId} is unreadable`, { cause: error });
          }
          room.lastSeq = seq;
          room.sinceSnapshot++;
          room.storedBytes += bytes.length;
        }
        if (!page.hasMore || page.updates.length === 0) break;
      }
    } catch (error) {
      room.awareness.destroy();
      room.staging.destroy();
      doc.destroy();
      throw error;
    }
    restage(room);
    this.#observer.roomLoaded?.({
      docId,
      ms: performance.now() - started,
      bytes: room.storedBytes,
      updates: room.sinceSnapshot,
    });
    return room;
  }

  /** Loads an encrypted room: its checkpoints and the log after the base, as stored. */
  async #hydrateSealed(room: Room, key: RoomKey): Promise<void> {
    const { log } = this.#options;
    const latest = await log.latestSnapshot(room.docId);
    const base =
      latest?.uptoSeq === key.baseSeq ? latest : await log.snapshotAt?.(room.docId, key.baseSeq);
    const sealed = newSealedState(key, this.#options.snapshotBytesPerHour);
    sealed.base = base && { uptoSeq: base.uptoSeq, bytes: base.bytes };
    sealed.latest =
      latest && latest.uptoSeq > key.baseSeq
        ? { uptoSeq: latest.uptoSeq, bytes: latest.bytes }
        : undefined;
    room.lastSeq = Math.max(key.baseSeq, latest?.uptoSeq ?? 0);
    for (;;) {
      const after = sealed.entries.at(-1)?.seq ?? key.baseSeq;
      const page = await log.readUpdates(room.docId, after);
      for (const { seq, bytes } of page.updates) {
        sealed.entries.push({ seq, bytes });
        room.lastSeq = Math.max(room.lastSeq, seq);
      }
      if (!page.hasMore || page.updates.length === 0) break;
    }
    room.sealed = sealed;
    updateSealedSize(room, sealed);
  }

  /**
   * @internal Makes an empty plain room end-to-end encrypted with `verifier` as its key. Runs
   * under the room lock. Plain members still connected are closed: they cannot read it.
   */
  async claim(room: Room, verifier: Uint8Array): Promise<'claimed' | 'refused' | 'failed'> {
    if (room.failed) return 'failed';
    if (room.sealed) return 'claimed';
    const { log } = this.#options;
    if (room.lastSeq > 0 || !log.claimRoomKey) return 'refused';
    let claimed: boolean;
    try {
      claimed = await log.claimRoomKey(room.docId, verifier);
    } catch (error) {
      this.fail(room, error);
      return 'failed';
    }
    if (room.failed) return 'failed';
    if (!claimed) return 'refused';
    room.sealed = newSealedState(
      { epoch: 0, verifier, baseSeq: 0 },
      this.#options.snapshotBytesPerHour,
    );
    for (const member of [...room.members]) {
      if (member.mode !== 'sealed') {
        member.fail(ErrorCode.KeyRequired, 'document is now end-to-end encrypted');
      }
    }
    this.#logger('info', 'document is end-to-end encrypted', { docId: room.docId });
    return 'claimed';
  }

  #onAwareness(room: Room, changes: AwarenessChanges, origin: unknown): void {
    const released: number[] = [];
    if (origin instanceof Peer) {
      for (const id of [...changes.added, ...changes.updated]) {
        origin.awarenessIds.add(id);
        room.awarenessOwners.set(id, origin);
      }
      for (const id of changes.removed) {
        origin.awarenessIds.delete(id);
        room.awarenessOwners.delete(id);
        released.push(id);
      }
    } else {
      // Removed by the awareness timeout: the owner went silent.
      for (const id of changes.removed) {
        room.awarenessOwners.get(id)?.awarenessIds.delete(id);
        room.awarenessOwners.delete(id);
        released.push(id);
      }
    }
    const changed = [...changes.added, ...changes.updated, ...changes.removed];
    const update = encodeAwarenessUpdate(room.awareness, changed);
    for (const member of room.members) {
      if (member !== origin) member.send({ type: MessageType.Awareness, update });
    }
    for (const id of released) this.#recoverClaim(room, id);
  }

  /**
   * @internal Applies a connection's validated awareness entries. A connection speaks only for
   * client ids it owns or newly claims (up to `maxAwarenessClients`), so nobody can overwrite or
   * remove someone else's presence. A claim on an id another connection owns is parked and
   * applied once that id is released.
   */
  applyAwareness(room: Room, peer: Peer, entries: readonly AwarenessEntry[]): void {
    if (room.failed || !room.members.has(peer)) return;
    const apply: AwarenessEntry[] = [];
    const parked: AwarenessEntry[] = [];
    let claims = 0;
    for (const entry of entries) {
      const owner = room.awarenessOwners.get(entry.id);
      if (owner === peer) {
        apply.push(entry);
      } else if (entry.state === null) {
        // Withdrawing a state this connection does not hold removes nothing (and must not make
        // the relay remember a clock for it), but it does cancel a claim parked for it.
        if (room.pendingClaims.get(entry.id)?.peer === peer) this.#dropClaim(room, entry.id);
      } else {
        claims++;
        (owner ? parked : apply).push(entry);
      }
    }
    const parkedIds = new Set(parked.map((entry) => entry.id));
    let otherClaims = 0;
    for (const id of peer.pendingIds) if (!parkedIds.has(id)) otherClaims++;
    if (peer.awarenessIds.size + otherClaims + claims > this.#options.maxAwarenessClients) {
      this.#observer.rejected?.('awareness_not_owned');
      return;
    }
    for (const entry of parked) {
      const previous = room.pendingClaims.get(entry.id);
      if (previous && previous.peer !== peer) previous.peer.pendingIds.delete(entry.id);
      room.pendingClaims.set(entry.id, { peer, entry });
      peer.pendingIds.add(entry.id);
      this.#observer.rejected?.('awareness_not_owned');
    }
    if (apply.length === 0) return;
    this.#pruneAwareness(room);
    applyAwarenessUpdate(room.awareness, encodeAwarenessEntries(apply), peer);
  }

  /** Applies a claim that was parked for `id`, now that its previous owner let it go. */
  #recoverClaim(room: Room, id: number): void {
    if (!room.pendingClaims.has(id)) return;
    // After the current change has been announced to everyone.
    queueMicrotask(() => {
      const pending = room.pendingClaims.get(id);
      if (!pending || room.awarenessOwners.has(id)) return;
      this.#dropClaim(room, id);
      this.applyAwareness(room, pending.peer, [pending.entry]);
    });
  }

  #dropClaim(room: Room, id: number): void {
    const pending = room.pendingClaims.get(id);
    if (!pending) return;
    room.pendingClaims.delete(id);
    pending.peer.pendingIds.delete(id);
  }

  /**
   * Forgets the clocks of removed clients once they are older than `awarenessRetentionMs`, and
   * the oldest beyond `maxRetainedAwareness`, so client id churn cannot grow a room forever.
   */
  #pruneAwareness(room: Room, now = Date.now()): void {
    const { awareness } = room;
    const { awarenessRetentionMs, maxRetainedAwareness } = this.#options;
    const retained: number[] = [];
    for (const [id, meta] of awareness.meta) {
      if (id === awareness.clientID || awareness.states.has(id)) continue;
      if (now - meta.lastUpdated >= awarenessRetentionMs) awareness.meta.delete(id);
      else retained.push(id);
    }
    // Map order is the order clients were first seen: forget the earliest first.
    for (const id of retained.slice(0, Math.max(0, retained.length - maxRetainedAwareness))) {
      awareness.meta.delete(id);
    }
  }

  /** @internal Called when a member leaves; schedules eviction of an empty room. */
  left(room: Room, peer: Peer): void {
    room.members.delete(peer);
    for (const id of [...peer.pendingIds]) this.#dropClaim(room, id);
    if (peer.awarenessIds.size > 0) this.#dropAwareness(room, peer, [...peer.awarenessIds]);
    this.#scheduleEviction(room);
  }

  #scheduleEviction(room: Room): void {
    if (room.members.size > 0 || room.failed) return;
    clearTimeout(room.evictTimer);
    room.evictTimer = setTimeout(() => this.#evict(room), this.#options.idleRoomMs);
  }

  /**
   * Announces that a departed peer's clients are gone. Unlike `removeAwarenessStates`, the clock
   * is not bumped, and the relay forgets the client entirely: when the peer reconnects, its next
   * announcement (clock + 1) is accepted again by the relay and by every other member.
   */
  #dropAwareness(room: Room, peer: Peer, ids: number[]): void {
    const present = ids.filter(
      (id) => room.awareness.meta.has(id) && room.awarenessOwners.get(id) === peer,
    );
    for (const id of ids) {
      if (room.awarenessOwners.get(id) === peer) room.awarenessOwners.delete(id);
    }
    if (present.length === 0) {
      for (const id of ids) this.#recoverClaim(room, id);
      return;
    }
    const update = encodeAwarenessUpdate(
      room.awareness,
      present,
      // A null state encodes removal; the typings only allow objects.
      new Map(present.map((id) => [id, null])) as unknown as Map<number, Record<string, unknown>>,
    );
    for (const id of present) {
      room.awareness.states.delete(id);
      room.awareness.meta.delete(id);
    }
    for (const member of room.members) member.send({ type: MessageType.Awareness, update });
    for (const id of present) this.#recoverClaim(room, id);
  }

  /** @internal */
  joined(room: Room): void {
    clearTimeout(room.evictTimer);
    room.evictTimer = undefined;
  }

  /** @internal Runs `work` after every earlier mutation of the room has finished. */
  withLock<T>(room: Room, work: () => Promise<T>): Promise<T> {
    const run = room.lock.then(work);
    room.lock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * @internal Storage failed for this room. Its document still holds only committed state, but
   * the outcome of the failed append is unknown, so drop the room and disconnect everyone.
   * Clients reconnect, the room is rebuilt from storage, and the clients' unacknowledged updates
   * fill in the rest.
   */
  fail(room: Room, error: unknown): void {
    if (room.failed) return;
    room.failed = true;
    this.#logger('warn', 'room storage failure', { docId: room.docId, error: String(error) });
    clearTimeout(room.evictTimer);
    room.evictTimer = undefined;
    this.#unregister(room);
    for (const member of [...room.members]) {
      member.fail(ErrorCode.Storage, 'storage failure');
    }
    room.awareness.destroy();
    room.staging.destroy();
    room.doc.destroy();
  }

  #evict(room: Room): void {
    if (room.members.size > 0 || room.failed) return;
    clearTimeout(room.evictTimer);
    room.evictTimer = undefined;
    if (!this.#unregister(room) || this.#evictions.has(room.docId)) return;
    const eviction = this.#compact(room).finally(() => {
      room.awareness.destroy();
      room.staging.destroy();
      room.doc.destroy();
      this.#evictions.delete(room.docId);
    });
    this.#evictions.set(room.docId, eviction);
  }

  /** Removes the room from the resident set if it is still the current one for its document. */
  #unregister(room: Room): boolean {
    if (this.#loaded.get(room.docId) !== room) return false;
    this.#loaded.delete(room.docId);
    this.#rooms.delete(room.docId);
    return true;
  }

  async #compact(room: Room): Promise<void> {
    await room.lock;
    // Only eligible rooms get a span: a skipped compaction did no work worth tracing. Encrypted
    // rooms are compacted by their clients (SealedSnapshot): the relay cannot read them.
    if (room.failed || room.sealed || room.sinceSnapshot < this.#options.compactAfterUpdates) {
      return;
    }
    const { log } = this.#options;
    const started = performance.now();
    const bytesBefore = room.storedBytes;
    try {
      // The span sees the failure (and marks itself as failed) before it is handled here.
      await this.span('room.compact', { 'mergeline.doc_id': room.docId }, async () => {
        // The room doc holds exactly the committed updates up to lastSeq, so the snapshot covers
        // lastSeq and the covered log can go.
        const snapshot = Y.encodeStateAsUpdate(room.doc);
        await log.putSnapshot(room.docId, room.lastSeq, snapshot);
        const pruned = await log.pruneUpdates(room.docId, room.lastSeq);
        const ms = performance.now() - started;
        this.#observer.compaction?.({
          docId: room.docId,
          ms,
          ok: true,
          pruned,
          bytesBefore,
          bytesAfter: snapshot.length,
        });
        this.#logger('info', 'compacted document', {
          docId: room.docId,
          uptoSeq: room.lastSeq,
          pruned,
          bytesBefore,
          bytesAfter: snapshot.length,
          ms: Math.round(ms),
        });
      });
    } catch (error) {
      this.#observer.compaction?.({
        docId: room.docId,
        ms: performance.now() - started,
        ok: false,
        pruned: 0,
        bytesBefore,
        bytesAfter: bytesBefore,
      });
      this.#logger('warn', 'compaction failed', { docId: room.docId, error: String(error) });
    }
  }
}

interface AwarenessChanges {
  added: number[];
  updated: number[];
  removed: number[];
}

class Peer {
  readonly awarenessIds = new Set<number>();
  /** Fixed by the first Hello: a connection never switches between plain and encrypted. */
  mode: 'plain' | 'sealed' | undefined;
  /** Client ids this connection has a parked claim on (see `Room.pendingClaims`). */
  readonly pendingIds = new Set<number>();
  readonly #assembler: ChunkAssembler;
  #room: Room | undefined;
  #queue: Promise<void> = Promise.resolve();
  #queued = 0;
  #queuedBytes = 0;
  #paused = false;
  #closed = false;
  #transferId = 0;
  #helloTimer: ReturnType<typeof setTimeout> | undefined;
  #expiryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Awareness rate budget: a token bucket refilled at `awarenessPerSecond`. */
  #awarenessTokens: number;
  #awarenessRefilledAt = Date.now();
  /** Awareness held back while over budget, the latest entry per client id. */
  #heldAwareness: Map<number, AwarenessEntry> | undefined;
  #heldTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly host: RoomHost,
    readonly docId: string,
    readonly socket: PeerSocket,
    readonly id: string,
  ) {
    this.#assembler = new ChunkAssembler({ maxMessageBytes: host.options.maxMessageBytes });
    this.#awarenessTokens = host.options.awarenessBurst;
    this.#helloTimer = setTimeout(
      () => this.fail(ErrorCode.HandshakeTimeout, 'no Hello received'),
      host.options.helloTimeoutMs,
    );
  }

  receive(frame: Uint8Array): void {
    if (this.#closed) return;
    let message: Message | undefined;
    try {
      message = this.#assembler.accept(decodeMessage(frame));
    } catch (error) {
      const code = error instanceof ProtocolError ? error.code : ErrorCode.BadMessage;
      this.fail(code, error instanceof Error ? error.message : 'bad message');
      return;
    }
    if (!message) return;
    if (!CLIENT_MESSAGES.has(message.type)) {
      // Diff, Ack, Error and their sealed variants only travel from the relay to clients.
      this.fail(ErrorCode.BadMessage, `unexpected message type ${message.type} from a client`);
      return;
    }
    const { maxQueuedMessages, maxQueuedBytes, pauseQueuedBytes } = this.host.options;
    if (message.type === MessageType.Awareness && message.update.length > maxAwarenessBytes(this)) {
      // Awareness is small by nature: refuse it before it takes queue space.
      this.fail(ErrorCode.TooLarge, 'awareness update too large');
      return;
    }
    const size = messageSize(message);
    if (this.#queued >= maxQueuedMessages || this.#queuedBytes + size > maxQueuedBytes) {
      this.fail(ErrorCode.Overloaded, 'too much data in flight');
      return;
    }
    this.#queued++;
    this.#queuedBytes += size;
    if (this.#queuedBytes > pauseQueuedBytes && !this.#paused && this.socket.pause) {
      this.#paused = true;
      this.socket.pause();
    }
    const current = message;
    const receivedAt = performance.now();
    this.#queue = this.#queue
      .then(() => (this.#closed ? undefined : this.#handle(current, receivedAt)))
      .catch((error: unknown) => {
        this.host.logger('warn', 'message handling failed', {
          docId: this.docId,
          error: String(error),
        });
        this.fail(ErrorCode.BadMessage, 'message handling failed');
      })
      .finally(() => {
        this.#queued--;
        this.#queuedBytes -= size;
        if (this.#paused && this.#queuedBytes <= pauseQueuedBytes / 2) {
          this.#paused = false;
          this.socket.resume?.();
        }
      });
  }

  async #handle(message: Message, receivedAt: number): Promise<void> {
    switch (message.type) {
      case MessageType.Hello:
        return this.host.span('sync.handshake', { 'mergeline.doc_id': this.docId }, () =>
          this.#hello(message.docId, message.token, message.stateVector, receivedAt),
        );
      case MessageType.Update:
        return this.host.span(
          'sync.update',
          { 'mergeline.doc_id': this.docId, 'mergeline.update_bytes': message.update.length },
          () => this.#update(message.ref, message.update),
        );
      case MessageType.Awareness:
        return this.#awareness(message.update);
      case MessageType.SealedHello:
        return this.host.span('sync.handshake', { 'mergeline.doc_id': this.docId }, () =>
          this.#sealedHello(
            message.docId,
            message.token,
            message.proof,
            message.afterSeq,
            receivedAt,
          ),
        );
      case MessageType.SealedSnapshot:
        return this.#sealedSnapshot(
          message.ref,
          message.uptoSeq,
          message.baseSeq,
          message.snapshot,
        );
      case MessageType.Rotate:
        return this.#rotate(message);
      default:
        this.fail(ErrorCode.BadMessage, `unexpected message type ${message.type}`);
    }
  }

  /** Checks a token, joins the room and returns it; fails the connection and returns undefined. */
  async #enter(docId: string, token: string): Promise<Room | undefined> {
    if (docId !== this.docId) {
      this.fail(ErrorCode.BadMessage, 'Hello is for a different document than the URL');
      return undefined;
    }
    // Every Hello is authorized, so a repeated Hello with a fresh token renews the session and
    // one with an expired token ends it.
    const { authorize } = this.host.options;
    const authorization = authorize ? await authorize(docId, token) : true;
    if (this.#closed) return undefined;
    if (authorization === false) {
      this.fail(ErrorCode.Unauthorized, 'invalid room token');
      return undefined;
    }
    this.#setExpiry(authorization === true ? undefined : authorization.expiresAt);
    if (this.#room) return this.#room;
    let room: Room;
    try {
      room = await this.host.room(docId);
    } catch (error) {
      if (error instanceof HostError) {
        this.fail(error.code, error.message);
        return undefined;
      }
      this.host.logger('warn', 'could not load document', { docId, error: String(error) });
      this.fail(ErrorCode.Storage, 'could not load document');
      return undefined;
    }
    if (this.#closed) return undefined;
    if (room.failed) {
      this.fail(ErrorCode.Storage, 'storage failure');
      return undefined;
    }
    return room;
  }

  #join(room: Room): void {
    if (this.#room) return;
    clearTimeout(this.#helloTimer);
    this.#room = room;
    room.members.add(this);
    this.host.joined(room);
  }

  async #sealedHello(
    docId: string,
    token: string,
    proof: Uint8Array,
    afterSeq: number,
    receivedAt: number,
  ): Promise<void> {
    if (this.mode === 'plain') {
      this.fail(ErrorCode.BadMessage, 'this session is not end-to-end encrypted');
      return;
    }
    if (proof.length !== PROOF_BYTES) {
      this.fail(ErrorCode.BadMessage, 'malformed access proof');
      return;
    }
    const verifier = await proofVerifier(proof);
    const rejoin = this.#room !== undefined;
    const room = await this.#enter(docId, token);
    if (!room) return;
    if (!room.sealed) {
      const outcome = await this.host.withLock(room, () => this.host.claim(room, verifier));
      if (this.#closed) return;
      if (outcome === 'failed') {
        this.fail(ErrorCode.Storage, 'storage failure');
        return;
      }
      if (outcome === 'refused') {
        this.fail(ErrorCode.KeyRejected, 'document is not end-to-end encrypted');
        return;
      }
    }
    const sealed = room.sealed!;
    if (!constantTimeEqual(verifier, sealed.verifier)) {
      this.fail(ErrorCode.KeyRejected, 'key does not open this document');
      return;
    }
    if (room.failed) {
      this.fail(ErrorCode.Storage, 'storage failure');
      return;
    }
    this.mode = 'sealed';
    this.#join(room);
    // Computed in the same turn as joining: every later commit is broadcast to this member.
    const diff = sealedDiff(room, sealed, afterSeq, this.host.options.sealedPageBytes);
    const sent = await this.#sendPaced(diff);
    if (sent) {
      this.host.observer.handshake?.({
        docId,
        ms: performance.now() - receivedAt,
        diffBytes:
          diff.snapshot.length +
          diff.check.length +
          diff.entries.reduce((sum, e) => sum + e.bytes.length, 0),
        rejoin,
      });
    }
    this.#sendRoomAwareness(room);
  }

  #sendRoomAwareness(room: Room): void {
    if (room.awareness.getStates().size > 0) {
      const ids = [...room.awareness.getStates().keys()];
      this.send({
        type: MessageType.Awareness,
        update: encodeAwarenessUpdate(room.awareness, ids),
      });
    }
  }

  /** Reads an envelope header of the given kind; fails the connection if it is not one. */
  #envelope(bytes: Uint8Array, kind: SealedKind): EnvelopeHeader | undefined {
    try {
      const header = readEnvelope(bytes);
      if (header.kind === kind) return header;
    } catch {
      // Reported below.
    }
    this.fail(ErrorCode.BadMessage, 'not a sealed envelope of the expected kind');
    return undefined;
  }

  #requireSealedRoom(): Room | undefined {
    const room = this.#requireRoom();
    if (!room) return undefined;
    if (this.mode !== 'sealed' || !room.sealed) {
      this.fail(ErrorCode.BadMessage, 'not an end-to-end encrypted session');
      return undefined;
    }
    return room;
  }

  async #sealedUpdate(room: Room, ref: number, update: Uint8Array): Promise<void> {
    const header = this.#envelope(update, SealedKind.Update);
    if (!header) return;
    await this.host.withLock(room, async () => {
      if (room.failed || this.#closed) return;
      const sealed = room.sealed!;
      if (header.epoch !== sealed.epoch) {
        this.fail(ErrorCode.KeyRejected, 'update sealed under another key');
        return;
      }
      if (room.storedBytes + update.length > this.host.options.maxSealedRoomBytes) {
        // The room is full: the client keeps the update queued and compacts first.
        this.host.observer.rejected?.('sealed_room_quota');
        this.send({ type: MessageType.SealedAck, ref, seq: 0, status: AckStatus.Refused });
        return;
      }
      // The relay cannot read the update, so it cannot tell a duplicate: a resend after a lost
      // Ack is stored again, and clients ignore it when they apply it.
      const seq = await this.#append(room, update);
      if (seq === undefined) return;
      sealed.entries.push({ seq, bytes: update });
      room.lastSeq = Math.max(room.lastSeq, seq);
      updateSealedSize(room, sealed);
      let recipients = 0;
      for (const member of room.members) {
        if (member === this) continue;
        if (member.send({ type: MessageType.Update, ref: seq, update })) recipients++;
      }
      this.host.observer.updateCommitted?.({ docId: room.docId, bytes: update.length, recipients });
      this.send({ type: MessageType.SealedAck, ref, seq, status: AckStatus.Stored });
    });
  }

  /** Appends to the log; on failure fails the room and returns undefined. */
  async #append(room: Room, update: Uint8Array): Promise<number | undefined> {
    const appendStarted = performance.now();
    let seq: number;
    try {
      seq = await this.host.span('storage.append', { 'mergeline.doc_id': room.docId }, () =>
        this.host.options.log.appendUpdate(room.docId, update, this.id),
      );
    } catch (error) {
      this.host.observer.append?.({
        docId: room.docId,
        ms: performance.now() - appendStarted,
        ok: false,
      });
      this.host.fail(room, error);
      return undefined;
    }
    this.host.observer.append?.({
      docId: room.docId,
      ms: performance.now() - appendStarted,
      ok: true,
    });
    return room.failed ? undefined : seq;
  }

  /**
   * A client's encrypted snapshot. The relay cannot read it, so it never lets it replace history
   * it cannot rebuild: the checkpoint the client names as its base (the current base or the
   * newest checkpoint) and every update after it stay stored, and only older ones go. Stored
   * only for the current key epoch, within the log, and within the room's snapshot rate and
   * byte budget.
   */
  async #sealedSnapshot(
    ref: number,
    uptoSeq: number,
    baseSeq: number,
    snapshot: Uint8Array,
  ): Promise<void> {
    const room = this.#requireSealedRoom();
    if (!room) return;
    const header = this.#envelope(snapshot, SealedKind.Snapshot);
    if (!header) return;
    await this.host.withLock(room, async () => {
      if (room.failed || this.#closed) return;
      const sealed = room.sealed!;
      const ack = (status: AckStatus, seq = 0) =>
        this.send({ type: MessageType.SealedAck, ref, seq, status });
      const knownBase = baseSeq === sealed.baseSeq || baseSeq === sealed.latest?.uptoSeq;
      if (
        header.epoch !== sealed.epoch ||
        !knownBase ||
        uptoSeq <= baseSeq ||
        uptoSeq > room.lastSeq
      ) {
        ack(AckStatus.Stale);
        return;
      }
      const { options } = this.host;
      const now = performance.now();
      refillSnapshotBudget(sealed, now, options.snapshotBytesPerHour);
      if (
        uptoSeq - baseSeq < options.minSnapshotUpdates ||
        now - sealed.snapshotAt < options.minSnapshotIntervalMs ||
        snapshot.length > sealed.snapshotBudget
      ) {
        this.host.observer.rejected?.('sealed_snapshot_throttled');
        ack(AckStatus.Refused);
        return;
      }
      const { log } = options;
      if (!log.putSealedSnapshot) {
        ack(AckStatus.Refused);
        return;
      }
      const bytesBefore = room.storedBytes;
      let stored: boolean;
      try {
        stored = await log.putSealedSnapshot(room.docId, {
          epoch: sealed.epoch,
          baseSeq,
          uptoSeq,
          snapshot,
        });
      } catch (error) {
        this.host.fail(room, error);
        return;
      }
      if (room.failed) return;
      if (!stored) {
        ack(AckStatus.Stale);
        return;
      }
      const base = baseSeq === sealed.baseSeq ? sealed.base : sealed.latest;
      const before = sealed.entries.length;
      sealed.baseSeq = baseSeq;
      sealed.base = base;
      sealed.latest = { uptoSeq, bytes: snapshot };
      sealed.entries = sealed.entries.filter((entry) => entry.seq > baseSeq);
      sealed.snapshotAt = now;
      sealed.snapshotBudget -= snapshot.length;
      updateSealedSize(room, sealed);
      this.host.observer.compaction?.({
        docId: room.docId,
        ms: performance.now() - now,
        ok: true,
        pruned: before - sealed.entries.length,
        bytesBefore,
        bytesAfter: room.storedBytes,
      });
      ack(AckStatus.Stored, uptoSeq);
    });
  }

  /** Replaces the document key; every other connection is closed, their key no longer works. */
  async #rotate(message: {
    ref: number;
    epoch: number;
    verifier: Uint8Array;
    uptoSeq: number;
    snapshot: Uint8Array;
  }): Promise<void> {
    const room = this.#requireSealedRoom();
    if (!room) return;
    const { ref, epoch, verifier, uptoSeq, snapshot } = message;
    if (verifier.length !== PROOF_BYTES) {
      this.fail(ErrorCode.BadMessage, 'malformed key verifier');
      return;
    }
    const header = this.#envelope(snapshot, SealedKind.Snapshot);
    if (!header) return;
    await this.host.withLock(room, async () => {
      if (room.failed || this.#closed) return;
      const sealed = room.sealed!;
      const { log } = this.host.options;
      const ack = (status: AckStatus, seq = 0) =>
        this.send({ type: MessageType.SealedAck, ref, seq, status });
      if (!log.rotateRoomKey) {
        ack(AckStatus.Refused);
        return;
      }
      // Refused unless the snapshot covers everything stored: the client catches up and retries.
      if (epoch !== sealed.epoch + 1 || header.epoch !== epoch || uptoSeq !== room.lastSeq) {
        ack(AckStatus.Stale);
        return;
      }
      let rotated: boolean;
      try {
        rotated = await log.rotateRoomKey(room.docId, {
          fromEpoch: sealed.epoch,
          epoch,
          verifier,
          uptoSeq,
          snapshot,
        });
      } catch (error) {
        this.host.fail(room, error);
        return;
      }
      if (room.failed) return;
      if (!rotated) {
        ack(AckStatus.Stale);
        return;
      }
      const next = newSealedState(
        { epoch, verifier, baseSeq: uptoSeq },
        this.host.options.snapshotBytesPerHour,
      );
      next.base = { uptoSeq, bytes: snapshot };
      room.sealed = next;
      updateSealedSize(room, next);
      for (const member of [...room.members]) {
        if (member !== this) member.fail(ErrorCode.KeyRejected, 'document key was rotated');
      }
      this.host.logger('info', 'document key rotated', { docId: room.docId, epoch });
      // Explicit status: in an empty room the rotation covers sequence number 0.
      ack(AckStatus.Stored, uptoSeq);
    });
  }

  async #hello(
    docId: string,
    token: string,
    stateVector: Uint8Array,
    receivedAt: number,
  ): Promise<void> {
    if (this.mode === 'sealed') {
      this.fail(ErrorCode.BadMessage, 'this session is end-to-end encrypted');
      return;
    }
    try {
      Y.decodeStateVector(stateVector);
    } catch {
      this.fail(ErrorCode.BadMessage, 'malformed state vector');
      return;
    }
    const rejoin = this.#room !== undefined;
    const room = await this.#enter(docId, token);
    if (!room) return;
    if (room.sealed) {
      this.fail(ErrorCode.KeyRequired, 'document is end-to-end encrypted');
      return;
    }
    this.mode = 'plain';
    this.#join(room);
    const diff = Y.encodeStateAsUpdate(room.doc, stateVector);
    const sent = await this.#sendPaced({
      type: MessageType.Diff,
      update: diff,
      stateVector: Y.encodeStateVector(room.doc),
    });
    if (sent) {
      this.host.observer.handshake?.({
        docId,
        ms: performance.now() - receivedAt,
        diffBytes: diff.length,
        rejoin,
      });
    }
    this.#sendRoomAwareness(room);
  }

  #setExpiry(expiresAt: number | undefined): void {
    clearTimeout(this.#expiryTimer);
    this.#expiryTimer = undefined;
    if (expiresAt === undefined) return;
    const delay = Math.min(Math.max(0, expiresAt - Date.now()), MAX_TIMER_MS);
    this.#expiryTimer = setTimeout(
      () => this.fail(ErrorCode.Unauthorized, 'room token expired'),
      delay,
    );
  }

  async #update(ref: number, update: Uint8Array): Promise<void> {
    const room = this.#requireRoom();
    if (!room) return;
    if (this.mode === 'sealed') return this.#sealedUpdate(room, ref, update);
    if (isEmptyUpdate(update)) {
      this.send({ type: MessageType.Ack, ref });
      return;
    }
    await this.host.withLock(room, async () => {
      if (room.failed || this.#closed) return;
      if (room.sealed) {
        this.fail(ErrorCode.KeyRequired, 'document is end-to-end encrypted');
        return;
      }
      // Integrate into the staging copy of the committed state first, so an update that cannot
      // be integrated never reaches the log and poisons every later load.
      let changed: boolean;
      try {
        changed = integrate(room.staging, update);
      } catch {
        restage(room);
        this.fail(ErrorCode.BadMessage, 'update cannot be integrated');
        return;
      }
      if (!changed) {
        // Nothing new (e.g. a resend after a lost Ack, or a duplicate of an update still waiting
        // for its dependencies): acknowledge without growing the log.
        this.host.observer.updateDuplicate?.({ docId: room.docId, bytes: update.length });
        this.send({ type: MessageType.Ack, ref });
        return;
      }
      if (pendingBytes(room.staging) > this.host.options.maxPendingBytes) {
        restage(room);
        this.fail(ErrorCode.TooLarge, 'too many updates with missing dependencies');
        return;
      }
      const seq = await this.#append(room, update);
      if (seq === undefined) return;
      // Committed: only now does the update become part of the room's state.
      Y.applyUpdate(room.doc, update);
      room.lastSeq = Math.max(room.lastSeq, seq);
      room.sinceSnapshot++;
      room.storedBytes += update.length;
      let recipients = 0;
      for (const member of room.members) {
        if (member === this) continue;
        if (member.send({ type: MessageType.Update, ref: seq, update })) recipients++;
      }
      this.host.observer.updateCommitted?.({
        docId: room.docId,
        bytes: update.length,
        recipients,
      });
      this.send({ type: MessageType.Ack, ref });
    });
  }

  #awareness(update: Uint8Array): void {
    const room = this.#requireRoom();
    if (!room) return;
    const { maxAwarenessClients, maxAwarenessStateBytes } = this.host.options;
    let entries: AwarenessEntry[];
    try {
      // The whole message is read and checked before any of it is applied.
      entries = readAwarenessEntries(update, maxAwarenessClients, maxAwarenessStateBytes);
    } catch (error) {
      if (error instanceof HostError) this.fail(error.code, error.message);
      else this.fail(ErrorCode.BadMessage, 'malformed awareness update');
      return;
    }
    if (this.mode === 'sealed' && !entries.every(isSealedEntry)) {
      // A presence state in the clear would leak names the room is meant to hide.
      this.fail(ErrorCode.BadMessage, 'presence states in an encrypted room must be sealed');
      return;
    }
    // One message speaks for each client id at most once; anything else is ambiguous.
    if (new Set(entries.map((entry) => entry.id)).size !== entries.length) {
      this.host.observer.rejected?.('awareness_not_owned');
      return;
    }
    if (this.#heldAwareness || !this.#takeAwarenessToken()) {
      this.#holdAwareness(entries);
      return;
    }
    this.host.applyAwareness(room, this, entries);
  }

  #takeAwarenessToken(): boolean {
    const { awarenessBurst, awarenessPerSecond } = this.host.options;
    const now = Date.now();
    const elapsed = Math.max(0, now - this.#awarenessRefilledAt);
    this.#awarenessRefilledAt = now;
    this.#awarenessTokens = Math.min(
      awarenessBurst,
      this.#awarenessTokens + (elapsed * awarenessPerSecond) / 1000,
    );
    if (this.#awarenessTokens < 1) return false;
    this.#awarenessTokens -= 1;
    return true;
  }

  /** Over budget: keep only the latest state per client id until a token is available. */
  #holdAwareness(entries: readonly AwarenessEntry[]): void {
    this.host.observer.rejected?.('awareness_throttled');
    let held = this.#heldAwareness ?? new Map<number, AwarenessEntry>();
    const fresh = entries.filter((entry) => !held.has(entry.id)).length;
    // Never hold more ids than one message may carry: a different set replaces what was held.
    if (held.size + fresh > this.host.options.maxAwarenessClients) held = new Map();
    for (const entry of entries) held.set(entry.id, entry);
    this.#heldAwareness = held;
    this.#scheduleHeld();
  }

  #scheduleHeld(): void {
    if (this.#heldTimer !== undefined) return;
    const { awarenessPerSecond } = this.host.options;
    const wait = Math.ceil(((1 - this.#awarenessTokens) * 1000) / awarenessPerSecond);
    this.#heldTimer = setTimeout(
      () => {
        this.#heldTimer = undefined;
        const room = this.#room;
        const held = this.#heldAwareness;
        if (this.#closed || !room || !held) return;
        if (!this.#takeAwarenessToken()) {
          this.#scheduleHeld();
          return;
        }
        this.#heldAwareness = undefined;
        this.host.applyAwareness(room, this, [...held.values()]);
      },
      Math.max(1, wait),
    );
  }

  #requireRoom(): Room | undefined {
    if (!this.#room) this.fail(ErrorCode.BadMessage, 'Hello required first');
    return this.#room;
  }

  /** Sends `message`; `true` when every frame was handed to the socket. */
  send(message: Message): boolean {
    if (this.#closed) return false;
    const frames = encodeFrames(message, this.host.options.maxFrameBytes, () => ++this.#transferId);
    let sent = true;
    for (const frame of frames) {
      if (this.#closed || this.socket.send(frame) === false) sent = false;
    }
    return sent;
  }

  /**
   * Sends a possibly large message frame by frame, waiting while the socket buffer is full.
   * Resolves `false` when the connection closed before everything was handed to the socket.
   */
  async #sendPaced(message: Message): Promise<boolean> {
    const frames = encodeFrames(message, this.host.options.maxFrameBytes, () => ++this.#transferId);
    const buffered = this.socket.bufferedAmount;
    for (const frame of frames) {
      while (buffered && buffered.call(this.socket) > this.host.options.paceBytes) {
        if (this.#closed) return false;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (this.#closed) return false;
      this.socket.send(frame);
    }
    return true;
  }

  /** Sends an Error and closes the connection. */
  fail(code: ErrorCode, message: string): void {
    if (this.#closed) return;
    this.host.observer.rejected?.(errorName(code));
    this.send({ type: MessageType.Error, code, message });
    this.socket.close(closeCodeFor(code), message);
    this.closed();
  }

  closed(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#helloTimer);
    clearTimeout(this.#expiryTimer);
    clearTimeout(this.#heldTimer);
    this.#heldTimer = undefined;
    this.#heldAwareness = undefined;
    this.#assembler.reset();
    this.host.forget(this);
    const room = this.#room;
    this.#room = undefined;
    if (room) this.host.left(room, this);
  }
}

const CLIENT_MESSAGES = new Set<number>([
  MessageType.Hello,
  MessageType.Update,
  MessageType.Awareness,
  MessageType.SealedHello,
  MessageType.SealedSnapshot,
  MessageType.Rotate,
]);

/**
 * The SealedDiff for a client that has applied everything up to `afterSeq`. A client that is
 * new (or behind the recovery base) rebuilds from the base and every update after it, and gets
 * the newest checkpoint to check. Entries stop at `pageBytes` (at least one is always sent);
 * `more` tells the client to ask for the rest.
 */
function sealedDiff(
  room: Room,
  sealed: SealedState,
  afterSeq: number,
  pageBytes: number,
): SealedDiffMessage {
  // A client ahead of the relay (its storage was reset) starts over.
  let from = afterSeq > room.lastSeq ? 0 : afterSeq;
  const rebuild = from === 0 || from < sealed.baseSeq;
  const base = rebuild ? sealed.base : undefined;
  const check = rebuild ? sealed.latest : undefined;
  if (rebuild) from = sealed.baseSeq;
  let budget = pageBytes - (base?.bytes.length ?? 0) - (check?.bytes.length ?? 0);
  const entries: SealedEntry[] = [];
  let more = false;
  for (const entry of sealed.entries) {
    if (entry.seq <= from) continue;
    if (entries.length > 0 && entry.bytes.length > budget) {
      more = true;
      break;
    }
    entries.push(entry);
    budget -= entry.bytes.length;
  }
  const newest = sealed.latest?.uptoSeq ?? sealed.baseSeq;
  return {
    type: MessageType.SealedDiff,
    epoch: sealed.epoch,
    lastSeq: room.lastSeq,
    sinceSnapshot: sealed.entries.filter((entry) => entry.seq > newest).length,
    snapshotSeq: base?.uptoSeq ?? 0,
    snapshot: base?.bytes ?? new Uint8Array(),
    checkSeq: check?.uptoSeq ?? 0,
    check: check?.bytes ?? new Uint8Array(),
    entries,
    more,
  };
}

function newSealedState(key: RoomKey, snapshotBytesPerHour: number): SealedState {
  return {
    epoch: key.epoch,
    verifier: key.verifier,
    baseSeq: key.baseSeq,
    base: undefined,
    latest: undefined,
    entries: [],
    snapshotAt: Number.NEGATIVE_INFINITY,
    snapshotBudget: snapshotBytesPerHour,
    budgetAt: performance.now(),
  };
}

function refillSnapshotBudget(sealed: SealedState, now: number, perHour: number): void {
  const refill = ((now - sealed.budgetAt) / 3_600_000) * perHour;
  sealed.snapshotBudget = Math.min(perHour, sealed.snapshotBudget + refill);
  sealed.budgetAt = now;
}

/** Recomputes what an encrypted room stores and how many updates follow its newest checkpoint. */
function updateSealedSize(room: Room, sealed: SealedState): void {
  const newest = sealed.latest?.uptoSeq ?? sealed.baseSeq;
  let bytes = (sealed.base?.bytes.length ?? 0) + (sealed.latest?.bytes.length ?? 0);
  let since = 0;
  for (const entry of sealed.entries) {
    bytes += entry.bytes.length;
    if (entry.seq > newest) since++;
  }
  room.storedBytes = bytes;
  room.sinceSnapshot = since;
}

function isSealedEntry(entry: AwarenessEntry): boolean {
  return (
    entry.state === null || sealedAwarenessEnvelope(strictUtf8.decode(entry.json)) !== undefined
  );
}

/** Bytes a queued client message holds in memory (fields plus a fixed overhead). */
function messageSize(message: Message): number {
  const overhead = 64;
  switch (message.type) {
    case MessageType.Update:
    case MessageType.Awareness:
      return overhead + message.update.length;
    case MessageType.Hello:
      return overhead + message.stateVector.length + message.token.length + message.docId.length;
    case MessageType.SealedHello:
      return overhead + message.proof.length + message.token.length + message.docId.length;
    case MessageType.SealedSnapshot:
      return overhead + message.snapshot.length;
    case MessageType.Rotate:
      return overhead + message.snapshot.length + message.verifier.length;
    default:
      return overhead;
  }
}

/**
 * Applies an update and reports whether it changed the document: newly integrated items or
 * deletions, or a change to what is waiting for missing dependencies.
 */
function integrate(doc: Y.Doc, update: Uint8Array): boolean {
  const before = pendingSignature(doc);
  let changed = false;
  const listener = () => (changed = true);
  doc.on('update', listener);
  try {
    Y.applyUpdate(doc, update);
  } finally {
    doc.off('update', listener);
  }
  return changed || !sameBytes(before, pendingSignature(doc));
}

function pendingSignature(doc: Y.Doc): Uint8Array[] {
  const { pendingStructs, pendingDs } = doc.store;
  return [pendingStructs?.update ?? new Uint8Array(), pendingDs ?? new Uint8Array()];
}

function pendingBytes(doc: Y.Doc): number {
  return pendingSignature(doc).reduce((sum, bytes) => sum + bytes.length, 0);
}

function sameBytes(a: Uint8Array[], b: Uint8Array[]): boolean {
  return a.every((bytes, i) => {
    const other = b[i]!;
    return bytes.length === other.length && bytes.every((byte, j) => byte === other[j]);
  });
}

/** Rebuilds the staging copy from the committed document, including its pending updates. */
function restage(room: Room): void {
  room.staging.destroy();
  const staging = new Y.Doc({ gc: true });
  Y.applyUpdate(staging, Y.encodeStateAsUpdate(room.doc));
  // Yjs keeps updates with missing dependencies in its V2 encoding, whatever format they came in.
  const { pendingStructs, pendingDs } = room.doc.store;
  if (pendingStructs) Y.applyUpdateV2(staging, pendingStructs.update);
  if (pendingDs) Y.applyUpdateV2(staging, pendingDs);
  room.staging = staging;
}

/** One client's entry of an awareness update, read and checked but not applied. */
interface AwarenessEntry {
  readonly id: number;
  readonly clock: number;
  /** The state's JSON as it arrived. */
  readonly json: Uint8Array;
  /** The parsed state: `null` withdraws it. */
  readonly state: Record<string, unknown> | null;
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/** Bytes an awareness message may take: its entries at their largest, plus framing. */
function maxAwarenessBytes(peer: Peer): number {
  const { maxAwarenessClients, maxAwarenessStateBytes } = peer.host.options;
  return 8 + maxAwarenessClients * (maxAwarenessStateBytes + 24);
}

/**
 * Reads every entry of an awareness update (y-protocols awareness encoding) and checks it: at
 * most `maxEntries` entries, each state at most `maxStateBytes` of JSON that is an object or
 * `null`, and no trailing bytes. Throws a {@link HostError} for the first problem, so a message
 * is either applied whole or not at all.
 */
function readAwarenessEntries(
  update: Uint8Array,
  maxEntries: number,
  maxStateBytes: number,
): AwarenessEntry[] {
  const malformed = (why: string) =>
    new HostError(ErrorCode.BadMessage, `malformed awareness update: ${why}`);
  const decoder = decoding.createDecoder(update);
  let count: number;
  const entries: AwarenessEntry[] = [];
  try {
    count = decoding.readVarUint(decoder);
    if (count > maxEntries) {
      throw new HostError(ErrorCode.TooLarge, 'awareness update speaks for too many clients');
    }
    for (let i = 0; i < count; i++) {
      const id = decoding.readVarUint(decoder);
      const clock = decoding.readVarUint(decoder);
      const json = decoding.readVarUint8Array(decoder);
      if (json.length > maxStateBytes) {
        throw new HostError(ErrorCode.TooLarge, 'awareness state too large');
      }
      let state: unknown;
      try {
        state = JSON.parse(strictUtf8.decode(json));
      } catch {
        throw malformed('state is not JSON');
      }
      if (state !== null && (typeof state !== 'object' || Array.isArray(state))) {
        throw malformed('state is not an object');
      }
      entries.push({ id, clock, json, state: state as Record<string, unknown> | null });
    }
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw malformed('truncated');
  }
  if (decoding.hasContent(decoder)) throw malformed('trailing bytes');
  return entries;
}

/** Encodes checked entries back into an awareness update, each state byte for byte. */
function encodeAwarenessEntries(entries: readonly AwarenessEntry[]): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, entries.length);
  for (const entry of entries) {
    encoding.writeVarUint(encoder, entry.id);
    encoding.writeVarUint(encoder, entry.clock);
    encoding.writeVarUint8Array(encoder, entry.json);
  }
  return encoding.toUint8Array(encoder);
}

/** An {@link UpdateLog} kept in memory, for the lab page and tests. */
export class MemoryUpdateLog implements UpdateLog {
  readonly #docs = new Map<
    string,
    {
      lastSeq: number;
      updates: Array<{ seq: number; bytes: Uint8Array }>;
      /** In ascending `uptoSeq` order. */
      snapshots: Array<{ uptoSeq: number; bytes: Uint8Array }>;
    }
  >();

  #doc(docId: string) {
    let doc = this.#docs.get(docId);
    if (!doc) {
      doc = { lastSeq: 0, updates: [], snapshots: [] };
      this.#docs.set(docId, doc);
    }
    return doc;
  }

  appendUpdate(docId: string, bytes: Uint8Array): Promise<number> {
    const doc = this.#doc(docId);
    const seq = ++doc.lastSeq;
    doc.updates.push({ seq, bytes: bytes.slice() });
    return Promise.resolve(seq);
  }

  readUpdates(docId: string, afterSeq: number, options: { limit?: number } = {}) {
    const doc = this.#doc(docId);
    const after = doc.updates.filter((update) => update.seq > afterSeq);
    const updates = after.slice(0, options.limit ?? 500);
    return Promise.resolve({ updates, hasMore: updates.length < after.length });
  }

  latestSnapshot(docId: string) {
    return Promise.resolve(this.#doc(docId).snapshots.at(-1));
  }

  snapshotAt(docId: string, uptoSeq: number) {
    return Promise.resolve(this.#doc(docId).snapshots.find((s) => s.uptoSeq === uptoSeq));
  }

  putSnapshot(docId: string, uptoSeq: number, bytes: Uint8Array): Promise<void> {
    this.#doc(docId).snapshots = [{ uptoSeq, bytes: bytes.slice() }];
    return Promise.resolve();
  }

  pruneUpdates(docId: string, uptoSeq: number): Promise<number> {
    const doc = this.#doc(docId);
    const before = doc.updates.length;
    doc.updates = doc.updates.filter((update) => update.seq > uptoSeq);
    return Promise.resolve(before - doc.updates.length);
  }

  readonly #keys = new Map<string, RoomKey>();

  roomKey(docId: string): Promise<RoomKey | undefined> {
    const key = this.#keys.get(docId);
    return Promise.resolve(key && { ...key });
  }

  claimRoomKey(docId: string, verifier: Uint8Array): Promise<boolean> {
    const doc = this.#doc(docId);
    if (this.#keys.has(docId) || doc.lastSeq > 0 || doc.snapshots.length > 0) {
      return Promise.resolve(false);
    }
    this.#keys.set(docId, { epoch: 0, verifier: verifier.slice(), baseSeq: 0 });
    return Promise.resolve(true);
  }

  rotateRoomKey(docId: string, rotation: KeyRotation): Promise<boolean> {
    const key = this.#keys.get(docId);
    if (key?.epoch !== rotation.fromEpoch) return Promise.resolve(false);
    this.#keys.set(docId, {
      epoch: rotation.epoch,
      verifier: rotation.verifier.slice(),
      baseSeq: rotation.uptoSeq,
    });
    const doc = this.#doc(docId);
    doc.snapshots = [{ uptoSeq: rotation.uptoSeq, bytes: rotation.snapshot.slice() }];
    doc.updates = doc.updates.filter((update) => update.seq > rotation.uptoSeq);
    return Promise.resolve(true);
  }

  putSealedSnapshot(docId: string, checkpoint: SealedCheckpoint): Promise<boolean> {
    const key = this.#keys.get(docId);
    if (key?.epoch !== checkpoint.epoch) return Promise.resolve(false);
    key.baseSeq = checkpoint.baseSeq;
    const doc = this.#doc(docId);
    doc.snapshots = [
      ...doc.snapshots.filter(
        (s) => s.uptoSeq === checkpoint.baseSeq && s.uptoSeq !== checkpoint.uptoSeq,
      ),
      { uptoSeq: checkpoint.uptoSeq, bytes: checkpoint.snapshot.slice() },
    ].sort((a, b) => a.uptoSeq - b.uptoSeq);
    doc.updates = doc.updates.filter((update) => update.seq > checkpoint.baseSeq);
    return Promise.resolve(true);
  }

  /** Every stored byte string of a document: its snapshots and its updates. */
  storedBytes(docId: string): Uint8Array[] {
    const doc = this.#doc(docId);
    return [...doc.snapshots.map((s) => s.bytes), ...doc.updates.map((u) => u.bytes)];
  }

  /** Number of stored updates for a document (after pruning). */
  size(docId: string): number {
    return this.#doc(docId).updates.length;
  }
}
