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
