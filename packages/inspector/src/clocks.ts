import * as Y from 'yjs';

/** Highest clock seen per client (exclusive: the next clock that client would use). */
export type StateVector = ReadonlyMap<number, number>;

export const stateVectorOf = (doc: Y.Doc): StateVector =>
  Y.decodeStateVector(Y.encodeStateVector(doc));

/** A run of one client's clocks, `from` inclusive, `to` exclusive. */
export interface ClockGap {
  readonly client: number;
  readonly from: number;
  readonly to: number;
}

export interface VectorDelta {
  /** Operations the reference has and the other party does not. */
  readonly lacks: readonly ClockGap[];
  /** Operations the other party has and the reference does not. */
  readonly extra: readonly ClockGap[];
}

const byClient = (a: ClockGap, b: ClockGap) => a.client - b.client;

/** Compares another party's state vector with the reference (the followed party). */
export function vectorDelta(reference: StateVector, other: StateVector): VectorDelta {
  const lacks: ClockGap[] = [];
  const extra: ClockGap[] = [];
  for (const client of new Set([...reference.keys(), ...other.keys()])) {
    const mine = reference.get(client) ?? 0;
    const theirs = other.get(client) ?? 0;
    if (mine > theirs) lacks.push({ client, from: theirs, to: mine });
    else if (theirs > mine) extra.push({ client, from: mine, to: theirs });
  }
  return { lacks: lacks.sort(byClient), extra: extra.sort(byClient) };
}

/** Highest clock per client over every vector: what a fully synced party would have. */
export function unionVector(vectors: Iterable<StateVector>): Map<number, number> {
  const union = new Map<number, number>();
  for (const vector of vectors) {
    for (const [client, clock] of vector) {
      union.set(client, Math.max(union.get(client) ?? 0, clock));
    }
  }
  return union;
}

/** Per client, how far `vector` is behind the union; clients it is level on are left out. */
export function deficits(vector: StateVector, union: StateVector): Map<number, number> {
  const behind = new Map<number, number>();
  for (const [client, clock] of union) {
    const missing = clock - (vector.get(client) ?? 0);
    if (missing > 0) behind.set(client, missing);
  }
  return behind;
}

/** Operations a gap list covers. */
export const gapSize = (gaps: readonly ClockGap[]): number =>
  gaps.reduce((sum, gap) => sum + gap.to - gap.from, 0);

/** Deleted ranges per client, sorted and merged. */
export function deleteRanges(doc: Y.Doc): Map<number, { clock: number; len: number }[]> {
  const set = Y.createDeleteSetFromStructStore(doc.store);
  const ranges = new Map<number, { clock: number; len: number }[]>();
  for (const [client, items] of [...set.clients.entries()].sort(([a], [b]) => a - b)) {
    const merged: { clock: number; len: number }[] = [];
    for (const { clock, len } of [...items].sort((a, b) => a.clock - b.clock)) {
      const last = merged.at(-1);
      if (last && clock <= last.clock + last.len) {
        last.len = Math.max(last.len, clock + len - last.clock);
      } else {
        merged.push({ clock, len });
      }
    }
    ranges.set(client, merged);
  }
  return ranges;
}

/** Merged delete ranges per client, as {@link deleteRanges} gives them. */
export type DeleteRanges = ReadonlyMap<number, readonly { clock: number; len: number }[]>;

/** Whether every unit `clock … clock + length − 1` of `client` is in the delete ranges. */
export function rangesCover(
  ranges: DeleteRanges,
  client: number,
  clock: number,
  length: number,
): boolean {
  const list = ranges.get(client);
  if (!list) return false;
  // Ranges are merged, so one range has to hold the whole run.
  let low = 0;
  let high = list.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const range = list[middle] as { clock: number; len: number };
    if (clock < range.clock) high = middle - 1;
    else if (clock >= range.clock + range.len) low = middle + 1;
    else return clock + length <= range.clock + range.len;
  }
  return false;
}

const end = (range: { clock: number; len: number } | undefined) =>
  range ? range.clock + range.len : Infinity;

/** Units of `a` that `b` does not cover, per client, as gaps. */
function subtract(a: DeleteRanges, b: DeleteRanges): ClockGap[] {
  const gaps: ClockGap[] = [];
  for (const [client, ranges] of a) {
    const others = b.get(client) ?? [];
    let next = 0;
    for (const { clock, len } of ranges) {
      let from = clock;
      const to = clock + len;
      // Skip the other ranges that end before this one starts.
      while (next < others.length && end(others[next]) <= from) next++;
      for (let at = next; at < others.length && from < to; at++) {
        const other = others[at] as { clock: number; len: number };
        if (other.clock >= to) break;
        if (other.clock > from) gaps.push({ client, from, to: other.clock });
        from = Math.max(from, other.clock + other.len);
      }
      if (from < to) gaps.push({ client, from, to });
    }
  }
  return gaps.sort((x, y) => x.client - y.client || x.from - y.from);
}

/**
 * Compares delete sets the way {@link vectorDelta} compares state vectors: deletions the
 * reference has and the other party lacks, and the other way round. Two parties with the same
 * state vector can still differ here, e.g. after an offline deletion.
 */
export function deleteDelta(reference: DeleteRanges, other: DeleteRanges): VectorDelta {
  return { lacks: subtract(reference, other), extra: subtract(other, reference) };
}
