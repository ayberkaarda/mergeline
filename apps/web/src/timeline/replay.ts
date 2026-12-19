import { type StructId, storedText, transactionOps } from '@mergeline/inspector';
import * as Y from 'yjs';
import type { Timeline } from './derive';
import { deleteSetRanges, indexRanges, splitByIndex } from './ranges';

/** A checkpoint of the replayed state is kept every this many updates. */
export const CHECKPOINT_EVERY = 64;

/** Most bytes the checkpoints may take together; the least recently used go first. */
export const CHECKPOINT_BYTES = 24 * 1024 * 1024;

interface Removed {
  readonly units: number;
  readonly text: string;
}

/** What one operation did, as read while its updates were applied. */
export interface OpSummary {
  /** The units it inserted, as one range of its client (empty when it inserted none). */
  readonly inserted: {
    readonly client: number;
    readonly clock: number;
    readonly length: number;
    /** Characters it typed, in order. */
    readonly text: string;
    /** Document nodes it added, e.g. `<listItem>`. */
    readonly nodes: readonly string[];
    readonly origin: StructId | null;
    readonly rightOrigin: StructId | null;
  } | null;
  /** The units it deleted itself, and their content. */
  readonly deleted: Removed | null;
  /**
   * Units that went with a deleted block while it was applied: text inside a block it deleted
   * that it had not seen, or text it inserted into a block someone had deleted.
   */
  readonly cascaded: Removed | null;
}

/** Who deleted a unit: the client, its operation and update, and whether it went with a block. */
export interface Deleter {
  readonly by: number;
  readonly op: number;
  readonly update: number;
  /** Removed because a block around it was deleted, not by name. */
  readonly cascade: boolean;
}

interface Deletion extends Deleter {
  readonly clock: number;
  readonly end: number;
}

/** A recording that cannot be replayed: an update waits for something never recorded. */
export class ReplayError extends Error {
  override name = 'ReplayError';
}

/** A fresh replay document; deleted content is kept so it can be shown. */
const replayDoc = () => new Y.Doc({ gc: false });

/** Whether a document holds updates that wait for something it lacks. */
export const hasPending = (doc: Y.Doc) =>
  doc.store.pendingStructs !== null || doc.store.pendingDs !== null;

const idKey = (id: Y.ID) => `${id.client}:${id.clock}`;

interface Piece {
  readonly client: number;
  readonly clock: number;
  readonly units: number;
  readonly text: string;
}

interface Collected {
  inserted: {
    client: number;
    clock: number;
    length: number;
    text: string;
    nodes: string[];
    origin: StructId | null;
    rightOrigin: StructId | null;
  } | null;
  deleted: Piece[];
  cascaded: Piece[];
}

function removed(pieces: readonly Piece[]): Removed | null {
  if (pieces.length === 0) return null;
  const sorted = [...pieces].sort((a, b) => a.client - b.client || a.clock - b.clock);
  return {
    units: sorted.reduce((sum, piece) => sum + piece.units, 0),
    text: sorted.map((piece) => piece.text).join(''),
  };
}

/**
 * Rebuilds the document at any point of a timeline. Position `p` means the starting content plus
 * the first `p` recorded updates, applied one by one in the order they were made, which is
 * causal: every update finds what it builds on. Operations only name stretches of updates.
 *
 * A checkpoint of the state is kept every {@link CHECKPOINT_EVERY} updates, within a byte budget;
 * one that was dropped is rebuilt from an earlier one when it is needed again. Moving forward
 * from the position shown applies only the updates in between.
 */
export class Replayer {
  readonly timeline: Timeline;
  /** Per operation. */
  readonly summaries: readonly OpSummary[];
  /** State vector of the starting content: text before it is not attributed. */
  readonly baseline: ReadonlyMap<number, number>;
  readonly #every: number;
  readonly #budget: number;
  readonly #updates: readonly Uint8Array[];
  readonly #base: Uint8Array;
  /** Checkpoints by position, least recently used first. */
  readonly #checkpoints = new Map<number, Uint8Array>();
  #cachedBytes = 0;
  /** Deletions per client of the deleted units, by clock; each unit is deleted once. */
  readonly #deletions = new Map<number, Deletion[]>();
  #doc: Y.Doc | undefined;
  #position = -1;

  constructor(
    timeline: Timeline,
    options: { readonly checkpointEvery?: number; readonly checkpointBytes?: number } = {},
  ) {
    this.timeline = timeline;
    this.#every = Math.max(1, Math.floor(options.checkpointEvery ?? CHECKPOINT_EVERY));
    this.#budget = Math.max(0, options.checkpointBytes ?? CHECKPOINT_BYTES);
    const { history } = timeline;
    this.#updates = history.updates.map((update) => update.update);
    const doc = replayDoc();
    Y.applyUpdate(doc, history.base);
    if (hasPending(doc)) throw new ReplayError('The starting content is incomplete.');
    this.baseline = Y.decodeStateVector(Y.encodeStateVector(doc));
    this.#base = Y.encodeStateAsUpdate(doc);

    const collected: Collected[] = timeline.ops.map(() => ({
      inserted: null,
      deleted: [],
      cascaded: [],
    }));
    /** Deleters of deleted blocks (and other types), for what goes with them. */
    const typeDeleters = new Map<string, Deleter>();

    history.updates.forEach((record, index) => {
      const op = timeline.opOf[index] ?? 0;
      const into = collected[op];
      const by = record.client;
      const named = indexRanges(deleteSetRanges(Y.decodeUpdate(record.update).ds));
      const read = (transaction: Y.Transaction) => {
        for (const change of transactionOps(transaction)) {
          if (change.kind !== 'ins' || change.client !== by || !into) continue;
          into.inserted ??= {
            client: by,
            clock: change.clock,
            length: 0,
            text: '',
            nodes: [],
            origin: change.origin,
            rightOrigin: change.rightOrigin,
          };
          into.inserted.clock = Math.min(into.inserted.clock, change.clock);
          into.inserted.length += change.length;
          if (change.contentKind === 'text') into.inserted.text += change.content ?? '';
          else if (change.contentKind === 'node' && change.content) {
            into.inserted.nodes.push(change.content);
          }
        }
        this.#readDeletions(transaction, named, { by, op, update: index }, typeDeleters, into);
      };
      doc.on('afterTransaction', read);
      try {
        Y.applyUpdate(doc, record.update);
      } finally {
        doc.off('afterTransaction', read);
      }
      if (hasPending(doc)) {
        throw new ReplayError(`Update ${index + 1} builds on changes the recording does not have.`);
      }
      if ((index + 1) % this.#every === 0) this.#remember(index + 1, Y.encodeStateAsUpdate(doc));
    });
    for (const list of this.#deletions.values()) list.sort((a, b) => a.clock - b.clock);
    this.summaries = collected.map((entry) => ({
      inserted: entry.inserted,
      deleted: removed(entry.deleted),
      cascaded: removed(entry.cascaded),
    }));
    this.#doc = doc;
    this.#position = this.#updates.length;
  }

  /** Number of recorded updates; positions run from 0 to this. */
  get length(): number {
    return this.#updates.length;
  }

  /** Bytes the checkpoints take now. */
  get cachedBytes(): number {
    return this.#cachedBytes;
  }

  /**
   * The document after the first `position` updates. The same document object is reused and
   * changed by later calls: read it, do not keep it or edit it.
   */
  docAt(position: number): Y.Doc {
    const target = Math.min(Math.max(0, Math.round(position)), this.#updates.length);
    const current = this.#doc;
    // Going on from the document shown is cheaper than a checkpoint when the gap is short.
    if (current && target >= this.#position && target - this.#position <= this.#every) {
      this.#apply(current, this.#position, target);
      this.#position = target;
      return current;
    }
    current?.destroy();
    this.#doc = undefined;
    const wanted = Math.floor(target / this.#every) * this.#every;
    let from = wanted;
    let bytes = this.#recall(from);
    while (!bytes) {
      from -= this.#every;
      bytes = this.#recall(from);
    }
    const doc = replayDoc();
    Y.applyUpdate(doc, bytes);
    if (from < wanted) {
      // That checkpoint was dropped: rebuild it on the way and keep it again.
      this.#apply(doc, from, wanted);
      this.#remember(wanted, Y.encodeStateAsUpdate(doc));
    }
    this.#apply(doc, wanted, target);
    this.#doc = doc;
    this.#position = target;
    return doc;
  }

  /**
   * Who deleted a unit among the first `position` updates: the client, operation and update,
   * and whether it went with a deleted block. Each unit is deleted once; a later deletion of the
   * same unit by someone else changes nothing and is not named.
   */
  deleterOf(client: number, clock: number, position: number): Deleter | undefined {
    const list = this.#deletions.get(client);
    if (!list) return undefined;
    let low = 0;
    let high = list.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const range = list[middle] as Deletion;
      if (clock < range.clock) high = middle - 1;
      else if (clock >= range.end) low = middle + 1;
      else return range.update < position ? range : undefined;
    }
    return undefined;
  }

  /** Releases the replay document. */
  destroy(): void {
    this.#doc?.destroy();
    this.#doc = undefined;
    this.#position = -1;
  }

  #apply(doc: Y.Doc, from: number, to: number): void {
    if (from >= to) return;
    doc.transact(() => {
      for (let index = from; index < to; index++) {
        Y.applyUpdate(doc, this.#updates[index] as Uint8Array);
      }
    });
  }

  #recall(position: number): Uint8Array | undefined {
    if (position <= 0) return this.#base;
    const bytes = this.#checkpoints.get(position);
    if (bytes) {
      // Most recently used goes last.
      this.#checkpoints.delete(position);
      this.#checkpoints.set(position, bytes);
    }
    return bytes;
  }

  #remember(position: number, bytes: Uint8Array): void {
    if (bytes.length > this.#budget) return;
    const previous = this.#checkpoints.get(position);
    if (previous) {
      this.#checkpoints.delete(position);
      this.#cachedBytes -= previous.length;
    }
    this.#checkpoints.set(position, bytes);
    this.#cachedBytes += bytes.length;
    for (const [oldest, old] of this.#checkpoints) {
      if (this.#cachedBytes <= this.#budget) break;
      this.#checkpoints.delete(oldest);
      this.#cachedBytes -= old.length;
    }
  }

  /**
   * Records what a transaction really deleted. Units its update named are deleted by its author;
   * the rest went with a deleted block (inside a block it deleted, or inserted into one deleted
   * before) and are credited to whoever deleted that block.
   */
  #readDeletions(
    transaction: Y.Transaction,
    named: ReturnType<typeof indexRanges>,
    deleter: Omit<Deleter, 'cascade'>,
    typeDeleters: Map<string, Deleter>,
    into: Collected | undefined,
  ): void {
    const { doc } = transaction;
    const parts: { client: number; from: number; to: number; cascade: boolean }[] = [];
    for (const { client, clock, len } of deleteSetRanges(transaction.deleteSet)) {
      const { covered, uncovered } = splitByIndex(named, client, clock, clock + len);
      for (const [from, to] of covered) parts.push({ client, from, to, cascade: false });
      for (const [from, to] of uncovered) parts.push({ client, from, to, cascade: true });
    }
    // Named deletions first, so the blocks they delete are known for what goes with them.
    parts.sort((a, b) => Number(a.cascade) - Number(b.cascade));
    for (const part of parts) {
      const structs = doc.store.clients.get(part.client);
      if (!structs) continue;
      for (let i = Y.findIndexSS(structs, part.from); i < structs.length; i++) {
        const item = structs[i];
        if (!item || item.id.clock >= part.to) break;
        const from = Math.max(part.from, item.id.clock);
        const to = Math.min(part.to, item.id.clock + item.length);
        let credited: Deleter = { ...deleter, cascade: false };
        if (part.cascade && item instanceof Y.Item) {
          const around = this.#blockDeleter(item, typeDeleters);
          // Without a deleted block around it (an overwritten attribute), it is the author's.
          if (around)
            credited = { ...around, op: deleter.op, update: deleter.update, cascade: true };
        }
        this.#note(part.client, from, to, credited);
        if (item instanceof Y.Item && item.content instanceof Y.ContentType) {
          typeDeleters.set(idKey(item.id), credited);
        }
        const piece = {
          client: part.client,
          clock: from,
          units: to - from,
          text: storedText(doc, part.client, from, to - from) ?? '',
        };
        if (credited.cascade) into?.cascaded.push(piece);
        else into?.deleted.push(piece);
      }
    }
  }

  /** Deleter of the nearest deleted block around an item. */
  #blockDeleter(item: Y.Item, typeDeleters: ReadonlyMap<string, Deleter>): Deleter | undefined {
    let parent = item.parent;
    while (parent instanceof Y.AbstractType && parent._item) {
      const found = typeDeleters.get(idKey(parent._item.id));
      if (found) return found;
      parent = parent._item.parent;
    }
    return undefined;
  }

  #note(client: number, clock: number, end: number, deleter: Deleter): void {
    let list = this.#deletions.get(client);
    if (!list) {
      list = [];
      this.#deletions.set(client, list);
    }
    list.push({ ...deleter, clock, end });
  }
}
