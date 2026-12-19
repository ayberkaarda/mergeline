import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { ChunkAssembler, encodeFrames } from './chunking.js';
import { decodeMessage, ErrorCode, isEmptyUpdate, MessageType, ProtocolError } from './protocol.js';
import type { Message } from './protocol.js';

/**
 * Room host: the relay side of the sync protocol, independent of any network or database. The
 * relay feeds it WebSocket frames; the lab page can run it in memory.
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
  putSnapshot(docId: string, uptoSeq: number, bytes: Uint8Array): Promise<void>;
  pruneUpdates(docId: string, uptoSeq: number): Promise<number>;
}

/** The host's view of one connection. */
export interface PeerSocket {
  send(frame: Uint8Array): void;
  close(code: number, reason: string): void;
}

/** What the host gives back for a connection: feed it frames, tell it when the socket closed. */
export interface PeerHandle {
  receive(frame: Uint8Array): void;
  closed(): void;
}

export type HostLogger = (level: 'info' | 'warn', msg: string, fields?: object) => void;

export interface RoomHostOptions {
  log: UpdateLog;
  /** Checks the room token from Hello. Without it every Hello is accepted. */
  authorize?: (docId: string, token: string) => boolean | Promise<boolean>;
  /** Largest frame sent to a peer; larger messages are chunked. */
  maxFrameBytes?: number;
  /** Largest inbound message after reassembling chunks. */
  maxMessageBytes?: number;
  /** A connection that has not sent Hello after this long is closed. */
  helloTimeoutMs?: number;
  /** An empty room is evicted from memory after this long. */
  idleRoomMs?: number;
  /** Inbound messages a peer may have waiting for processing before it is disconnected. */
  maxQueuedMessages?: number;
  /** On eviction, compact the log into a snapshot once this many updates follow the last one. */
  compactAfterUpdates?: number;
  logger?: HostLogger;
}

/** WebSocket close code used for protocol errors: 4000 + {@link ErrorCode}. */
export const closeCodeFor = (code: ErrorCode): number => 4000 + code;

interface Room {
  docId: string;
  doc: Y.Doc;
  awareness: Awareness;
  members: Set<Peer>;
  lastSeq: number;
  sinceSnapshot: number;
  /** Persistence operations in flight; eviction waits for them. */
  inflight: Set<Promise<unknown>>;
  evictTimer: ReturnType<typeof setTimeout> | undefined;
  failed: boolean;
}

export class RoomHost {
  readonly #options: Required<Omit<RoomHostOptions, 'authorize' | 'logger'>> &
    Pick<RoomHostOptions, 'authorize'>;
  readonly #logger: HostLogger;
  readonly #rooms = new Map<string, Promise<Room>>();
  readonly #peers = new Set<Peer>();
  /** Evictions in progress, so {@link close} can wait for their compaction to finish. */
  readonly #evictions = new Set<Promise<void>>();

  constructor(options: RoomHostOptions) {
    this.#options = {
      maxFrameBytes: 256 * 1024,
      maxMessageBytes: 32 * 1024 * 1024,
      helloTimeoutMs: 10_000,
      idleRoomMs: 30_000,
      maxQueuedMessages: 64,
      compactAfterUpdates: 200,
      ...options,
    };
    this.#logger = options.logger ?? (() => undefined);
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
    await Promise.all(this.#evictions);
  }

  /** @internal */
  get options() {
    return this.#options;
  }

  /** @internal */
  get logger(): HostLogger {
    return this.#logger;
  }

  /** @internal */
  forget(peer: Peer): void {
    this.#peers.delete(peer);
  }

  /** @internal Returns the room, hydrating it from the log on first use. */
  room(docId: string): Promise<Room> {
    let room = this.#rooms.get(docId);
    if (!room) {
      room = this.#hydrate(docId);
      this.#rooms.set(docId, room);
      room.catch(() => this.#rooms.delete(docId));
    }
    return room;
  }

  async #hydrate(docId: string): Promise<Room> {
    const { log } = this.#options;
    const doc = new Y.Doc({ gc: true });
    const room: Room = {
      docId,
      doc,
      awareness: new Awareness(doc),
      members: new Set(),
      lastSeq: 0,
      sinceSnapshot: 0,
      inflight: new Set(),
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
      }
      for (;;) {
        const page = await log.readUpdates(docId, room.lastSeq);
        for (const { seq, bytes } of page.updates) {
          try {
            Y.applyUpdate(doc, bytes);
          } catch (error) {
            this.#logger('warn', 'skipping unreadable stored update', {
              docId,
              seq,
              error: String(error),
            });
          }
          room.lastSeq = seq;
          room.sinceSnapshot++;
        }
        if (!page.hasMore || page.updates.length === 0) break;
      }
    } catch (error) {
      room.awareness.destroy();
      doc.destroy();
      throw error;
    }
    return room;
  }

  #onAwareness(room: Room, changes: AwarenessChanges, origin: unknown): void {
    if (origin instanceof Peer) {
      for (const id of [...changes.added, ...changes.updated]) origin.awarenessIds.add(id);
      for (const id of changes.removed) origin.awarenessIds.delete(id);
    }
    const changed = [...changes.added, ...changes.updated, ...changes.removed];
    const update = encodeAwarenessUpdate(room.awareness, changed);
    for (const member of room.members) {
      if (member !== origin) member.send({ type: MessageType.Awareness, update });
    }
  }

  /** @internal Called when a member leaves; schedules eviction of an empty room. */
  left(room: Room, peer: Peer): void {
    room.members.delete(peer);
    if (peer.awarenessIds.size > 0) this.#dropAwareness(room, [...peer.awarenessIds]);
    if (room.members.size === 0 && !room.failed) {
      clearTimeout(room.evictTimer);
      room.evictTimer = setTimeout(() => this.#evict(room), this.#options.idleRoomMs);
    }
  }

  /**
   * Announces that a departed peer's clients are gone. Unlike `removeAwarenessStates`, the clock
   * is not bumped, and the relay forgets the client entirely: when the peer reconnects, its next
   * announcement (clock + 1) is accepted again by the relay and by every other member.
   */
  #dropAwareness(room: Room, ids: number[]): void {
    const present = ids.filter((id) => room.awareness.meta.has(id));
    if (present.length === 0) return;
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
  }

  /** @internal */
  joined(room: Room): void {
    clearTimeout(room.evictTimer);
    room.evictTimer = undefined;
  }

  /**
   * @internal Storage failed for this room: its in-memory state may now be ahead of the log, so
   * drop it and disconnect everyone. Clients reconnect, the room is rebuilt from storage, and
   * the clients' unacknowledged updates fill in the rest.
   */
  fail(room: Room, error: unknown): void {
    if (room.failed) return;
    room.failed = true;
    this.#logger('warn', 'room storage failure', { docId: room.docId, error: String(error) });
    this.#detach(room);
    for (const member of [...room.members]) {
      member.fail(ErrorCode.Storage, 'storage failure');
    }
    room.awareness.destroy();
    room.doc.destroy();
  }

  #detach(room: Room): void {
    clearTimeout(room.evictTimer);
    room.evictTimer = undefined;
    void this.#rooms.get(room.docId)?.then((current) => {
      if (current === room) this.#rooms.delete(room.docId);
    });
  }

  #evict(room: Room): void {
    if (room.members.size > 0 || room.failed) return;
    this.#rooms.delete(room.docId);
    clearTimeout(room.evictTimer);
    room.evictTimer = undefined;
    const eviction = this.#compact(room).finally(() => {
      room.awareness.destroy();
      room.doc.destroy();
      this.#evictions.delete(eviction);
    });
    this.#evictions.add(eviction);
  }

  async #compact(room: Room): Promise<void> {
    await Promise.allSettled(room.inflight);
    if (room.failed || room.sinceSnapshot < this.#options.compactAfterUpdates) return;
    const { log } = this.#options;
    const started = Date.now();
    try {
      // The room doc holds exactly the updates up to lastSeq: every append was applied to it
      // and nothing else was, so the snapshot covers lastSeq and the covered log can go.
      await log.putSnapshot(room.docId, room.lastSeq, Y.encodeStateAsUpdate(room.doc));
      const pruned = await log.pruneUpdates(room.docId, room.lastSeq);
      this.#logger('info', 'compacted document', {
        docId: room.docId,
        uptoSeq: room.lastSeq,
        pruned,
        ms: Date.now() - started,
      });
    } catch (error) {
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
  readonly #assembler: ChunkAssembler;
  #room: Room | undefined;
  #queue: Promise<void> = Promise.resolve();
  #queued = 0;
  #closed = false;
  #transferId = 0;
  #helloTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly host: RoomHost,
    readonly docId: string,
    readonly socket: PeerSocket,
    readonly id: string,
  ) {
    this.#assembler = new ChunkAssembler({ maxMessageBytes: host.options.maxMessageBytes });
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
    if (this.#queued >= this.host.options.maxQueuedMessages) {
      this.fail(ErrorCode.Overloaded, 'too many messages in flight');
      return;
    }
    this.#queued++;
    const current = message;
    this.#queue = this.#queue
      .then(() => (this.#closed ? undefined : this.#handle(current)))
      .catch((error: unknown) => {
        this.host.logger('warn', 'message handling failed', {
          docId: this.docId,
          error: String(error),
        });
        this.fail(ErrorCode.BadMessage, 'message handling failed');
      })
      .finally(() => this.#queued--);
  }

  async #handle(message: Message): Promise<void> {
    switch (message.type) {
      case MessageType.Hello:
        return this.#hello(message.docId, message.token, message.stateVector);
      case MessageType.Update:
        return this.#update(message.ref, message.update);
      case MessageType.Awareness: {
        const room = this.#requireRoom();
        if (!room) return;
        try {
          applyAwarenessUpdate(room.awareness, message.update, this);
        } catch {
          this.fail(ErrorCode.BadMessage, 'malformed awareness update');
        }
        return;
      }
      default:
        this.fail(ErrorCode.BadMessage, `unexpected message type ${message.type}`);
    }
  }

  async #hello(docId: string, token: string, stateVector: Uint8Array): Promise<void> {
    if (docId !== this.docId) {
      this.fail(ErrorCode.BadMessage, 'Hello is for a different document than the URL');
      return;
    }
    let room = this.#room;
    if (!room) {
      const { authorize } = this.host.options;
      if (authorize && !(await authorize(docId, token))) {
        this.fail(ErrorCode.Unauthorized, 'invalid room token');
        return;
      }
      try {
        room = await this.host.room(docId);
      } catch (error) {
        this.host.logger('warn', 'could not load document', { docId, error: String(error) });
        this.fail(ErrorCode.Storage, 'could not load document');
        return;
      }
      if (this.#closed || room.failed) {
        if (room.failed) this.fail(ErrorCode.Storage, 'storage failure');
        return;
      }
      clearTimeout(this.#helloTimer);
      this.#room = room;
      room.members.add(this);
      this.host.joined(room);
    }
    let diff: Uint8Array;
    try {
      diff = Y.encodeStateAsUpdate(room.doc, stateVector);
    } catch {
      this.fail(ErrorCode.BadMessage, 'malformed state vector');
      return;
    }
    this.send({ type: MessageType.Diff, update: diff, stateVector: Y.encodeStateVector(room.doc) });
    if (room.awareness.getStates().size > 0) {
      const ids = [...room.awareness.getStates().keys()];
      this.send({
        type: MessageType.Awareness,
        update: encodeAwarenessUpdate(room.awareness, ids),
      });
    }
  }

  async #update(ref: number, update: Uint8Array): Promise<void> {
    const room = this.#requireRoom();
    if (!room) return;
    if (isEmptyUpdate(update)) {
      this.send({ type: MessageType.Ack, ref });
      return;
    }
    // Reject malformed updates before they can reach the log and poison every later load.
    try {
      Y.decodeUpdate(update);
    } catch {
      this.fail(ErrorCode.BadMessage, 'malformed update');
      return;
    }
    if (!applyAndDetectChange(room.doc, update)) {
      // Nothing new (e.g. a resend after a lost Ack): acknowledge without growing the log.
      this.send({ type: MessageType.Ack, ref });
      return;
    }
    const append = this.host.options.log.appendUpdate(room.docId, update, this.id);
    room.inflight.add(append);
    let seq: number;
    try {
      seq = await append;
    } catch (error) {
      this.host.fail(room, error);
      return;
    } finally {
      room.inflight.delete(append);
    }
    if (room.failed) return;
    room.lastSeq = Math.max(room.lastSeq, seq);
    room.sinceSnapshot++;
    for (const member of room.members) {
      if (member !== this) member.send({ type: MessageType.Update, ref: seq, update });
    }
    this.send({ type: MessageType.Ack, ref });
  }

  #requireRoom(): Room | undefined {
    if (!this.#room) this.fail(ErrorCode.BadMessage, 'Hello required first');
    return this.#room;
  }

  send(message: Message): void {
    if (this.#closed) return;
    const frames = encodeFrames(message, this.host.options.maxFrameBytes, () => ++this.#transferId);
    for (const frame of frames) this.socket.send(frame);
  }

  /** Sends an Error and closes the connection. */
  fail(code: ErrorCode, message: string): void {
    if (this.#closed) return;
    this.send({ type: MessageType.Error, code, message });
    this.socket.close(closeCodeFor(code), message);
    this.closed();
  }

  closed(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#helloTimer);
    this.#assembler.reset();
    this.host.forget(this);
    const room = this.#room;
    this.#room = undefined;
    if (room) this.host.left(room, this);
  }
}

/**
 * Applies an update and reports whether it changed the document: new items, new deletions, or
 * items parked until their dependencies arrive.
 */
function applyAndDetectChange(doc: Y.Doc, update: Uint8Array): boolean {
  let changed = false;
  const listener = () => (changed = true);
  doc.on('update', listener);
  try {
    Y.applyUpdate(doc, update);
  } finally {
    doc.off('update', listener);
  }
  return changed || doc.store.pendingStructs !== null || doc.store.pendingDs !== null;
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
