import { type StructId, transactionOps } from '@mergeline/inspector';
import * as Y from 'yjs';
import type { Timeline } from './derive';

/** A snapshot of the replayed state is kept every this many operations. */
export const SNAPSHOT_EVERY = 64;

/** What one operation did, as read while it was applied. */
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
  /** The units it deleted and their content. */
  readonly deleted: { readonly units: number; readonly text: string } | null;
}

interface Deletion {
  readonly clock: number;
  readonly end: number;
  readonly op: number;
  readonly by: number;
}

/** A fresh replay document; deleted content is kept so it can be shown. */
const replayDoc = () => new Y.Doc({ gc: false });

/**
 * Rebuilds the document at any point of a timeline. Position `p` means the starting content plus
 * the first `p` operations. A snapshot of the state is kept every {@link SNAPSHOT_EVERY}
 * operations, so reaching any position applies one snapshot and fewer than that many operations;
 * moving forward from the position shown applies only the operations in between.
 */
export class Replayer {
  readonly timeline: Timeline;
  readonly summaries: readonly OpSummary[];
  /** State vector of the starting content: text before it is not attributed. */
  readonly baseline: ReadonlyMap<number, number>;
  readonly #every: number;
  readonly #updates: readonly Uint8Array[];
  readonly #snapshots: Uint8Array[] = [];
  readonly #deletions = new Map<number, Deletion[]>();
  #doc: Y.Doc | undefined;
  #position = -1;

  constructor(timeline: Timeline, options: { readonly snapshotEvery?: number } = {}) {
    this.timeline = timeline;
    this.#every = Math.max(1, options.snapshotEvery ?? SNAPSHOT_EVERY);
    this.#updates = timeline.ops.map((op) =>
      op.updates.length === 1 ? (op.updates[0] as Uint8Array) : Y.mergeUpdates([...op.updates]),
    );
    const doc = replayDoc();
    Y.applyUpdate(doc, timeline.history.base);
    this.baseline = Y.decodeStateVector(Y.encodeStateVector(doc));
    const summaries: OpSummary[] = [];
    this.#snapshots.push(Y.encodeStateAsUpdate(doc));
    this.#updates.forEach((update, index) => {
      const op = timeline.ops[index];
      let summary: OpSummary = { inserted: null, deleted: null };
      const read = (transaction: Y.Transaction) => {
        summary = summarize(transactionOps(transaction), op?.client ?? 0);
      };
      doc.on('afterTransaction', read);
      Y.applyUpdate(doc, update);
      doc.off('afterTransaction', read);
      summaries.push(summary);
      if (op) this.#noteDeletions(update, index, op.client);
      if ((index + 1) % this.#every === 0) this.#snapshots.push(Y.encodeStateAsUpdate(doc));
    });
    this.summaries = summaries;
    this.#doc = doc;
    this.#position = this.#updates.length;
  }

  /** Number of operations; positions run from 0 to this. */
  get length(): number {
    return this.#updates.length;
  }

  /**
   * The document after the first `position` operations. The same document object is reused and
   * changed by later calls: read it, do not keep it or edit it.
   */
  docAt(position: number): Y.Doc {
    const target = Math.min(Math.max(0, Math.round(position)), this.#updates.length);
    const current = this.#doc;
    // Going on from the document shown is cheaper than a snapshot when the gap is short.
    const forward =
      current !== undefined && target >= this.#position && target - this.#position <= this.#every;
    let doc: Y.Doc;
    let from: number;
    if (forward && current) {
      doc = current;
      from = this.#position;
    } else {
      current?.destroy();
      const snapshot = Math.floor(target / this.#every);
      doc = replayDoc();
      Y.applyUpdate(doc, this.#snapshots[snapshot] as Uint8Array);
      from = snapshot * this.#every;
    }
    if (from < target) {
      doc.transact(() => {
        for (let index = from; index < target; index++) {
          Y.applyUpdate(doc, this.#updates[index] as Uint8Array);
        }
      });
    }
    this.#doc = doc;
    this.#position = target;
    return doc;
  }

  /**
   * Who deleted a unit, among the first `position` operations: the client and the operation.
   * Concurrent deletions of one unit name the earliest.
   */
  deleterOf(
    client: number,
    clock: number,
    position: number,
  ): { readonly by: number; readonly op: number } | undefined {
    const ranges = this.#deletions.get(client);
    if (!ranges) return undefined;
    for (const range of ranges) {
      if (range.op >= position) break;
      if (clock >= range.clock && clock < range.end) return { by: range.by, op: range.op };
    }
    return undefined;
  }

  /** Releases the replay document. */
  destroy(): void {
    this.#doc?.destroy();
    this.#doc = undefined;
    this.#position = -1;
  }

  #noteDeletions(update: Uint8Array, op: number, by: number): void {
    for (const [client, ranges] of Y.decodeUpdate(update).ds.clients) {
      let list = this.#deletions.get(client);
      if (!list) {
        list = [];
        this.#deletions.set(client, list);
      }
      for (const { clock, len } of ranges) list.push({ clock, end: clock + len, op, by });
    }
  }
}

function summarize(ops: ReturnType<typeof transactionOps>, client: number): OpSummary {
  let inserted: {
    client: number;
    clock: number;
    length: number;
    text: string;
    nodes: string[];
    origin: StructId | null;
    rightOrigin: StructId | null;
  } | null = null;
  let deletedUnits = 0;
  let deletedText = '';
  for (const op of ops) {
    if (op.kind === 'ins') {
      if (op.client !== client) continue;
      if (!inserted) {
        inserted = {
          client,
          clock: op.clock,
          length: 0,
          text: '',
          nodes: [],
          origin: op.origin,
          rightOrigin: op.rightOrigin,
        };
      }
      inserted.length += op.length;
      if (op.contentKind === 'text') inserted.text += op.content ?? '';
      else if (op.contentKind === 'node' && op.content) inserted.nodes.push(op.content);
    } else {
      deletedUnits += op.length;
      deletedText += op.content ?? '';
    }
  }
  return {
    inserted,
    deleted: deletedUnits > 0 ? { units: deletedUnits, text: deletedText } : null,
  };
}
