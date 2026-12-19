import * as Y from 'yjs';
import { head, printable, sameId, type StructId } from './ids';
import { RingBuffer } from './ring';

/** Rows kept per party: the newest ones, so a long fuzz run does not grow memory. */
export const OP_LOG_CAPACITY = 500;

/**
 * Content kept per row, in UTF-16 units. A folded run (or a pasted block) keeps its full clock
 * range but only the start of its text, so the log stays bounded in bytes as well as rows.
 */
export const OP_PREVIEW_CHARS = 160;

/** Typing within this gap extends the previous row instead of adding one per keystroke. */
const RUN_GAP_MS = 1500;

export type OpKind = 'ins' | 'del' | 'net';
/** Made by the party itself, or received from elsewhere. */
export type OpSource = 'local' | 'remote';
/**
 * What an inserted struct holds: text, a node of the document tree (`<paragraph>`), a formatting
 * mark, another value (attribute, embed), or content the sender had already collected.
 */
export type ContentKind = 'text' | 'node' | 'format' | 'value' | 'collected';

/** One operation as decoded from an update, before it is placed in a log. */
export interface DecodedOp {
  readonly kind: 'ins' | 'del';
  readonly client: number;
  readonly clock: number;
  readonly length: number;
  /** Printable content; `null` when the update does not carry it (collected or unknown). */
  readonly content: string | null;
  readonly contentKind: ContentKind;
  readonly origin: StructId | null;
  readonly rightOrigin: StructId | null;
}

export interface OpRecord extends Omit<DecodedOp, 'kind'> {
  readonly kind: OpKind;
  /** Position in the party's log, counting from 1; dropped rows keep their numbers. */
  readonly seq: number;
  /** Wall-clock time the row was recorded (ms). */
  readonly at: number;
  readonly source: OpSource;
  /** Who sent it: `relay` for a client's remote rows, the client's label for the relay's rows. */
  readonly from: string | undefined;
  /**
   * Who performed it, when that is known: the author of an insert, this party for its own
   * deletions, the sending client for the relay. A delete set does not name who deleted, so a
   * deletion that arrives from the relay has no actor.
   */
  readonly actor: number | undefined;
  /** Text of a `net` row, e.g. `cable cut on A`. */
  readonly note: string | undefined;
  /** Bumped whenever the row is extended by more typing. */
  readonly rev: number;
  /** {@link content} holds only the start of the text (see {@link OP_PREVIEW_CHARS}). */
  readonly clipped?: true | undefined;
}

const toId = (id: Y.ID | null): StructId | null =>
  id ? { client: id.client, clock: id.clock } : null;

function describeType(type: Y.AbstractType<unknown>): string {
  if (type instanceof Y.XmlElement) return `<${type.nodeName}>`;
  if (type instanceof Y.XmlText) return '<text>';
  if (type instanceof Y.XmlFragment) return '<fragment>';
  if (type instanceof Y.Text) return '<Y.Text>';
  if (type instanceof Y.Map) return '<Y.Map>';
  if (type instanceof Y.Array) return '<Y.Array>';
  return '<type>';
}

const stringify = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};

/** Content of an item as the inspector shows it. */
export function describeContent(item: Y.Item): { content: string | null; kind: ContentKind } {
  const content = item.content;
  if (content instanceof Y.ContentString) return { content: printable(content.str), kind: 'text' };
  if (content instanceof Y.ContentDeleted) return { content: null, kind: 'collected' };
  if (content instanceof Y.ContentType) {
    return { content: describeType(content.type as Y.AbstractType<unknown>), kind: 'node' };
  }
  if (content instanceof Y.ContentFormat) {
    return { content: `${content.key}=${stringify(content.value)}`, kind: 'format' };
  }
  const values = content.getContent();
  const text = values.map(stringify).join(', ');
  return {
    content: printable(item.parentSub !== null ? `${item.parentSub}=${text}` : text),
    kind: 'value',
  };
}

/**
 * Text of the units `clock … clock + length − 1` of `client` as `doc` holds them, or `null` if
 * any of it was collected or is not in the store.
 */
export function storedText(doc: Y.Doc, client: number, clock: number, length: number) {
  const structs = doc.store.clients.get(client);
  if (!structs) return null;
  let text = '';
  let at = clock;
  const end = clock + length;
  try {
    while (at < end) {
      const struct = structs[Y.findIndexSS(structs, at)];
      if (!(struct instanceof Y.Item)) return null;
      const from = at - struct.id.clock;
      const to = Math.min(end, struct.id.clock + struct.length) - struct.id.clock;
      const content = struct.content;
      if (content instanceof Y.ContentString) {
        // Clocks count UTF-16 units of the raw string: slice it before escaping.
        text += printable(content.str.slice(from, to));
      } else {
        const described = describeContent(struct).content;
        if (described === null) return null;
        text += described;
      }
      at = struct.id.clock + to;
    }
  } catch {
    return null;
  }
  return text;
}

/**
 * What one transaction integrated into its document: the structs it added and the units it
 * deleted. Call it from the document's `afterTransaction` event, before Yjs collects deleted
 * content. Unlike {@link decodeOps} on the applied update, nothing the document already had is
 * listed again: a replayed delete set only yields the ranges that are new to this document.
 */
export function transactionOps(transaction: Y.Transaction): DecodedOp[] {
  const { doc, beforeState, afterState, deleteSet } = transaction;
  const ops: DecodedOp[] = [];
  for (const [client, after] of afterState) {
    const before = beforeState.get(client) ?? 0;
    const structs = doc.store.clients.get(client);
    if (after <= before || !structs) continue;
    for (let index = Y.findIndexSS(structs, before); index < structs.length; index++) {
      const struct = structs[index];
      if (!struct || struct.id.clock >= after) break;
      const item = struct instanceof Y.Item ? struct : undefined;
      const described = item
        ? describeContent(item)
        : { content: null, kind: 'collected' as const };
      ops.push({
        kind: 'ins',
        client,
        clock: struct.id.clock,
        length: struct.length,
        content: described.content,
        contentKind: described.kind,
        origin: toId(item?.origin ?? null),
        rightOrigin: toId(item?.rightOrigin ?? null),
      });
    }
  }
  for (const [client, ranges] of deleteSet.clients) {
    for (const { clock, len } of ranges) {
      ops.push({
        kind: 'del',
        client,
        clock,
        length: len,
        content: storedText(doc, client, clock, len),
        contentKind: 'text',
        origin: null,
        rightOrigin: null,
      });
    }
  }
  return ops;
}

/**
 * The insertions and deletions an update carries, in the order it lists them. Deleted content
 * is looked up in `doc` (after the update was applied) when one is given.
 */
export function decodeOps(update: Uint8Array, doc?: Y.Doc): DecodedOp[] {
  const { structs, ds } = Y.decodeUpdate(update);
  const ops: DecodedOp[] = [];
  for (const struct of structs) {
    if (struct instanceof Y.Item) {
      const { content, kind } = describeContent(struct);
      ops.push({
        kind: 'ins',
        client: struct.id.client,
        clock: struct.id.clock,
        length: struct.length,
        content,
        contentKind: kind,
        origin: toId(struct.origin),
        rightOrigin: toId(struct.rightOrigin),
      });
    } else if (struct instanceof Y.GC) {
      ops.push({
        kind: 'ins',
        client: struct.id.client,
        clock: struct.id.clock,
        length: struct.length,
        content: null,
        contentKind: 'collected',
        origin: null,
        rightOrigin: null,
      });
    }
    // Skip structs only mark gaps in a merged update; they carry nothing.
  }
  for (const [client, ranges] of ds.clients) {
    for (const { clock, len } of ranges) {
      ops.push({
        kind: 'del',
        client,
        clock,
        length: len,
        content: doc ? storedText(doc, client, clock, len) : null,
        contentKind: 'text',
        origin: null,
        rightOrigin: null,
      });
    }
  }
  return ops;
}

/** The row `next` becomes when it continues `previous` (typing or erasing a run), if it does. */
export function extendRun(previous: OpRecord, next: OpRecord): OpRecord | undefined {
  if (
    previous.kind !== next.kind ||
    previous.source !== next.source ||
    previous.from !== next.from ||
    previous.actor !== next.actor ||
    previous.client !== next.client ||
    next.at - previous.at > RUN_GAP_MS ||
    previous.content === null ||
    next.content === null
  ) {
    return undefined;
  }
  if (next.kind === 'ins') {
    const continues =
      previous.contentKind === 'text' &&
      next.contentKind === 'text' &&
      next.clock === previous.clock + previous.length &&
      sameId(next.origin, { client: previous.client, clock: next.clock - 1 }) &&
      sameId(next.rightOrigin, previous.rightOrigin);
    if (!continues) return undefined;
    return {
      ...previous,
      length: previous.length + next.length,
      // A clipped row already holds as much of the start as it keeps.
      content: previous.clipped ? previous.content : previous.content + next.content,
      at: next.at,
      rev: previous.rev + 1,
    };
  }
  if (next.kind === 'del') {
    // Backspace erases the unit before the previous one; forward delete the one after.
    if (next.clock + next.length === previous.clock) {
      return {
        ...previous,
        clock: next.clock,
        length: previous.length + next.length,
        content: next.content + previous.content,
        at: next.at,
        rev: previous.rev + 1,
      };
    }
    if (next.clock === previous.clock + previous.length) {
      return {
        ...previous,
        length: previous.length + next.length,
        content: previous.clipped ? previous.content : previous.content + next.content,
        at: next.at,
        rev: previous.rev + 1,
      };
    }
  }
  return undefined;
}

export type NewOp = Omit<OpRecord, 'seq' | 'rev'>;

/** The row with its content cut to {@link OP_PREVIEW_CHARS}; its clocks and length stay whole. */
function preview(row: OpRecord): OpRecord {
  if (row.content === null || row.content.length <= OP_PREVIEW_CHARS) return row;
  return { ...row, content: head(row.content, OP_PREVIEW_CHARS), clipped: true };
}

/** One party's operation log: newest rows kept, runs of typing folded into one row. */
export class OpLog {
  readonly #rows: RingBuffer<OpRecord>;

  constructor(capacity = OP_LOG_CAPACITY) {
    this.#rows = new RingBuffer(capacity);
  }

  /** Rows ever recorded; the newest row has this number. */
  get total(): number {
    return this.#rows.total;
  }

  get size(): number {
    return this.#rows.size;
  }

  add(op: NewOp): OpRecord {
    const last = this.#rows.last();
    const record: OpRecord = { ...op, seq: this.#rows.total + 1, rev: 0 };
    const extended = last && op.kind !== 'net' ? extendRun(last, record) : undefined;
    if (extended) {
      const kept = preview(extended);
      this.#rows.replaceLast(kept);
      return kept;
    }
    const kept = preview(record);
    this.#rows.push(kept);
    return kept;
  }

  rows(): OpRecord[] {
    return this.#rows.toArray();
  }

  clear(): void {
    this.#rows.clear();
  }
}
