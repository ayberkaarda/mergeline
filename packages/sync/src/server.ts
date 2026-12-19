import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { ChunkAssembler, encodeFrames } from './chunking.js';
import { decodeMessage, ErrorCode, isEmptyUpdate, MessageType, ProtocolError } from './protocol.js';
import type { Message } from './protocol.js';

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

interface Room {
  docId: string;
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
    // Only eligible rooms get a span: a skipped compaction did no work worth tracing.
    if (room.failed || room.sinceSnapshot < this.#options.compactAfterUpdates) return;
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
    if (
      message.type !== MessageType.Hello &&
      message.type !== MessageType.Update &&
      message.type !== MessageType.Awareness
    ) {
      // Diff, Ack and Error only travel from the relay to clients.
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
      default:
        this.fail(ErrorCode.BadMessage, `unexpected message type ${message.type}`);
    }
  }

  async #hello(
    docId: string,
    token: string,
    stateVector: Uint8Array,
    receivedAt: number,
  ): Promise<void> {
    if (docId !== this.docId) {
      this.fail(ErrorCode.BadMessage, 'Hello is for a different document than the URL');
      return;
    }
    try {
      Y.decodeStateVector(stateVector);
    } catch {
      this.fail(ErrorCode.BadMessage, 'malformed state vector');
      return;
    }
    // Every Hello is authorized, so a repeated Hello with a fresh token renews the session and
    // one with an expired token ends it.
    const { authorize } = this.host.options;
    const authorization = authorize ? await authorize(docId, token) : true;
    if (this.#closed) return;
    if (authorization === false) {
      this.fail(ErrorCode.Unauthorized, 'invalid room token');
      return;
    }
    this.#setExpiry(authorization === true ? undefined : authorization.expiresAt);

    let room = this.#room;
    const rejoin = room !== undefined;
    if (!room) {
      try {
        room = await this.host.room(docId);
      } catch (error) {
        if (error instanceof HostError) {
          this.fail(error.code, error.message);
          return;
        }
        this.host.logger('warn', 'could not load document', { docId, error: String(error) });
        this.fail(ErrorCode.Storage, 'could not load document');
        return;
      }
      if (this.#closed) return;
      if (room.failed) {
        this.fail(ErrorCode.Storage, 'storage failure');
        return;
      }
      clearTimeout(this.#helloTimer);
      this.#room = room;
      room.members.add(this);
      this.host.joined(room);
    }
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
    if (room.awareness.getStates().size > 0) {
      const ids = [...room.awareness.getStates().keys()];
      this.send({
        type: MessageType.Awareness,
        update: encodeAwarenessUpdate(room.awareness, ids),
      });
    }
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
    if (isEmptyUpdate(update)) {
      this.send({ type: MessageType.Ack, ref });
      return;
    }
    await this.host.withLock(room, async () => {
      if (room.failed || this.#closed) return;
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
      let seq: number;
      const appendStarted = performance.now();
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
        return;
      }
      this.host.observer.append?.({
        docId: room.docId,
        ms: performance.now() - appendStarted,
        ok: true,
      });
      if (room.failed) return;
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

/** Bytes a queued client message holds in memory (fields plus a fixed overhead). */
function messageSize(message: Message): number {
  const overhead = 64;
  switch (message.type) {
    case MessageType.Update:
    case MessageType.Awareness:
      return overhead + message.update.length;
    case MessageType.Hello:
      return overhead + message.stateVector.length + message.token.length + message.docId.length;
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
      snapshot?: { uptoSeq: number; bytes: Uint8Array };
    }
  >();

  #doc(docId: string) {
    let doc = this.#docs.get(docId);
    if (!doc) {
      doc = { lastSeq: 0, updates: [] };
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
    return Promise.resolve(this.#doc(docId).snapshot);
  }

  putSnapshot(docId: string, uptoSeq: number, bytes: Uint8Array): Promise<void> {
    this.#doc(docId).snapshot = { uptoSeq, bytes: bytes.slice() };
    return Promise.resolve();
  }

  pruneUpdates(docId: string, uptoSeq: number): Promise<number> {
    const doc = this.#doc(docId);
    const before = doc.updates.length;
    doc.updates = doc.updates.filter((update) => update.seq > uptoSeq);
    return Promise.resolve(before - doc.updates.length);
  }

  /** Number of stored updates for a document (after pruning). */
  size(docId: string): number {
    return this.#doc(docId).updates.length;
  }
}
