/** A run of units of one client: `clock … clock + len − 1`. */
export interface UnitRange {
  readonly client: number;
  readonly clock: number;
  readonly len: number;
}

/** Ranges per client, sorted by clock and merged: `[from, to)` pairs. */
export type RangeIndex = ReadonlyMap<number, readonly (readonly [number, number])[]>;

/** The ranges of a Yjs delete set, as a flat list. */
export function deleteSetRanges(ds: {
  readonly clients: ReadonlyMap<number, readonly { clock: number; len: number }[]>;
}): UnitRange[] {
  const ranges: UnitRange[] = [];
  for (const [client, list] of ds.clients) {
    for (const { clock, len } of list) if (len > 0) ranges.push({ client, clock, len });
  }
  return ranges;
}

/** Sorts and merges ranges per client, for {@link splitByIndex} and {@link subtractRanges}. */
export function indexRanges(ranges: Iterable<UnitRange>): RangeIndex {
  const byClient = new Map<number, [number, number][]>();
  for (const { client, clock, len } of ranges) {
    if (len <= 0) continue;
    let list = byClient.get(client);
    if (!list) {
      list = [];
      byClient.set(client, list);
    }
    list.push([clock, clock + len]);
  }
  for (const [client, list] of byClient) {
    list.sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const range of list) {
      const last = merged.at(-1);
      if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
      else merged.push([range[0], range[1]]);
    }
    byClient.set(client, merged);
  }
  return byClient;
}

/** Index of the first range in `list` that ends after `clock`. */
function firstEndingAfter(list: readonly (readonly [number, number])[], clock: number): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((list[middle] as readonly [number, number])[1] <= clock) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * Splits `from … to − 1` of `client` into the parts the index covers and the parts it does not,
 * each in clock order.
 */
export function splitByIndex(
  index: RangeIndex,
  client: number,
  from: number,
  to: number,
): { covered: [number, number][]; uncovered: [number, number][] } {
  const covered: [number, number][] = [];
  const uncovered: [number, number][] = [];
  const list = index.get(client) ?? [];
  let at = from;
  for (let i = firstEndingAfter(list, from); i < list.length && at < to; i++) {
    const [start, end] = list[i] as readonly [number, number];
    if (start >= to) break;
    if (start > at) uncovered.push([at, start]);
    const coveredFrom = Math.max(at, start);
    const coveredTo = Math.min(to, end);
    if (coveredFrom < coveredTo) covered.push([coveredFrom, coveredTo]);
    at = Math.max(at, coveredTo);
  }
  if (at < to) uncovered.push([at, to]);
  return { covered, uncovered };
}

/** What is left of `ranges` once everything in `index` is taken out. */
export function subtractRanges(ranges: readonly UnitRange[], index: RangeIndex): UnitRange[] {
  const left: UnitRange[] = [];
  for (const { client, clock, len } of ranges) {
    for (const [from, to] of splitByIndex(index, client, clock, clock + len).uncovered) {
      left.push({ client, clock: from, len: to - from });
    }
  }
  return left;
}
