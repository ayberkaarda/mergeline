import type { CrdtItem, ItemId } from '@mergeline/crdt-wasm';

/**
 * The Mergeline CRDT's byte formats (see `crates/mergeline-crdt/src/encoding.rs`), read on the
 * JavaScript side where the sync code has to look inside a message before or without applying
 * it. Every integer is an unsigned LEB128 varint.
 *
 * ```text
 * update       = 0x01 replicas runs deletes
 * replicas     = count replica-id*
 * runs         = count (replica-index seq flags [left] [right] content)*
 * deletes      = count (replica-index range-count (gap len)*)*
 * state-vector = 0x02 count (replica-id count)*
 * ```
 */

/** For every replica, how many of its items a document holds. */
export type CrdtVector = ReadonlyMap<number, number>;

/** Ids of one inserted run: `length` items of `replica` from `seq` on. */
export interface RunIds {
  readonly replica: number;
  readonly seq: number;
  readonly length: number;
}

/** Deleted items of one replica: sequence numbers `start` up to `start + length`. */
export interface DeleteRange {
  readonly replica: number;
  readonly start: number;
  readonly length: number;
}

/** What an update holds, without its content: the ids it inserts and the ids it deletes. */
export interface UpdateSummary {
  readonly runs: readonly RunIds[];
  readonly deletes: readonly DeleteRange[];
}

const TAG_UPDATE = 0x01;
const TAG_STATE_VECTOR = 0x02;

const FLAG_LEFT = 1;
const FLAG_RIGHT = 2;
const FLAG_LEFT_IS_PREV = 4;
const FLAG_RAW_UTF16 = 8;
const KNOWN_FLAGS = FLAG_LEFT | FLAG_RIGHT | FLAG_LEFT_IS_PREV | FLAG_RAW_UTF16;

const MAX_U32 = 0xffff_ffff;

const utf8 = new TextDecoder('utf-8', { fatal: true });

class Reader {
  #at = 0;
  readonly #bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  byte(): number {
    const byte = this.#bytes[this.#at++];
    if (byte === undefined) throw new Error('Message ends early');
    return byte;
  }

  varint(): number {
    let value = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = this.byte();
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) {
        if (value > MAX_U32) throw new Error('Varint value too large');
        return value;
      }
    }
    throw new Error('Varint too long');
  }

  take(length: number): Uint8Array {
    if (length > this.#bytes.length - this.#at) throw new Error('Message ends early');
    const out = this.#bytes.subarray(this.#at, this.#at + length);
    this.#at += length;
    return out;
  }

  finish(): void {
    if (this.#at !== this.#bytes.length) throw new Error('Bytes after the message');
  }
}

/** Decodes an encoded state vector; throws on malformed input. */
export function decodeVector(bytes: Uint8Array): CrdtVector {
  const reader = new Reader(bytes);
  if (reader.byte() !== TAG_STATE_VECTOR) throw new Error('Not a state vector');
  const vector = new Map<number, number>();
  for (let left = reader.varint(); left > 0; left--) {
    const replica = reader.varint();
    vector.set(replica, reader.varint());
  }
  reader.finish();
  return vector;
}

/**
 * Reads the ids an encoded update inserts and deletes, with the same structural checks as the
 * Rust decoder; throws on malformed input. Applying can still refuse an update that decodes
 * (content that conflicts with items the document holds).
 */
export function decodeUpdate(bytes: Uint8Array): UpdateSummary {
  const reader = new Reader(bytes);
  if (reader.byte() !== TAG_UPDATE) throw new Error('Not an update');
  const replicas: number[] = [];
  for (let left = reader.varint(); left > 0; left--) replicas.push(reader.varint());
  const replica = () => {
    const index = reader.varint();
    const id = replicas[index];
    if (id === undefined) throw new Error(`Replica index ${index} out of range`);
    return id;
  };

  const runs: RunIds[] = [];
  for (let left = reader.varint(); left > 0; left--) {
    const id = { replica: replica(), seq: reader.varint() };
    const flags = reader.byte();
    if ((flags & ~KNOWN_FLAGS) !== 0) throw new Error('Unknown run flags');
    let origin: ItemId | null = null;
    if ((flags & FLAG_LEFT) === 0) {
      if ((flags & FLAG_LEFT_IS_PREV) !== 0) throw new Error('Malformed run');
    } else if ((flags & FLAG_LEFT_IS_PREV) !== 0) {
      if (id.seq === 0) throw new Error('Malformed run');
      origin = { replica: id.replica, seq: id.seq - 1 };
    } else {
      origin = { replica: replica(), seq: reader.varint() };
    }
    const right = (flags & FLAG_RIGHT) === 0 ? null : { replica: replica(), seq: reader.varint() };
    let length: number;
    if ((flags & FLAG_RAW_UTF16) === 0) {
      length = utf8.decode(reader.take(reader.varint())).length;
    } else {
      length = reader.varint();
      for (let unit = 0; unit < length; unit++) {
        if (reader.varint() > 0xffff) throw new Error('Unit out of range');
      }
    }
    if (length === 0 || id.seq + length > MAX_U32) throw new Error('Malformed run');
    // Origins must be items that existed before the run: not the run itself, nor later ones.
    const earlier = (o: ItemId | null) => o === null || o.replica !== id.replica || o.seq < id.seq;
    const same = origin !== null && right !== null && sameItem(origin, right);
    if (!earlier(origin) || !earlier(right) || same) throw new Error('Malformed run');
    runs.push({ ...id, length });
  }

  const deletes: DeleteRange[] = [];
  for (let groups = reader.varint(); groups > 0; groups--) {
    const id = replica();
    let end = 0;
    for (let ranges = reader.varint(); ranges > 0; ranges--) {
      const start = end + reader.varint();
      const length = reader.varint();
      end = start + length;
      if (end > MAX_U32) throw new Error('Delete range overflows');
      if (length > 0) deletes.push({ replica: id, start, length });
    }
  }
  reader.finish();
  return { runs, deletes };
}

const sameItem = (a: ItemId, b: ItemId) => a.replica === b.replica && a.seq === b.seq;

/** Whether `vector` holds an item `other` does not have. */
export function hasMoreThan(vector: CrdtVector, other: CrdtVector): boolean {
  for (const [replica, count] of vector) {
    if (count > (other.get(replica) ?? 0)) return true;
  }
  return false;
}

/** Whether an update inserts an item a document with `vector` does not hold yet. */
export function insertsBeyond(update: UpdateSummary, vector: CrdtVector): boolean {
  return update.runs.some((run) => run.seq + run.length > (vector.get(run.replica) ?? 0));
}

/** Lookup of the ids a list of delete ranges covers. */
export class DeleteSet {
  readonly #ranges = new Map<number, DeleteRange[]>();

  constructor(ranges: readonly DeleteRange[]) {
    for (const range of ranges) {
      const list = this.#ranges.get(range.replica);
      if (list) list.push(range);
      else this.#ranges.set(range.replica, [range]);
    }
  }

  has(id: ItemId): boolean {
    const list = this.#ranges.get(id.replica);
    return (
      list?.some((range) => id.seq >= range.start && id.seq < range.start + range.length) ?? false
    );
  }
}

/** Whether a document's items include a deletion that `deletes` lacks. */
export const deletesMissingFrom = (items: readonly CrdtItem[], deletes: DeleteSet): boolean =>
  items.some((item) => item.deleted && !deletes.has(item.id));

/** Whether `deletes` would delete one of a document's items that is still visible. */
export const deletesNewTo = (items: readonly CrdtItem[], deletes: DeleteSet): boolean =>
  items.some((item) => !item.deleted && deletes.has(item.id));
