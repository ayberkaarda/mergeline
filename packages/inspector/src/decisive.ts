import { sameId, type StructId } from './ids';
import { indexItems, type ItemIndex, itemAt, type StoreItem } from './items';

/**
 * Two items that were inserted at the same place without either author having seen the other,
 * and the rule that put them in their order.
 *
 * Yjs integrates an item between its left origin and its right origin (YATA). Items that share
 * the left origin compete for the same place; while scanning them, Yjs puts the one with the
 * lower client id to the left. When the right origins are the same as well, neither origin
 * separates the two, so the client id alone decides. Only that case is reported: it can be
 * proven from the store, and it is exactly a concurrent insert at the same position (an author
 * who had seen the other item would have used it as an origin).
 *
 * The origins of a run belong to its first unit only: every later unit was inserted right after
 * the unit before it and Yjs merged it into the run. So the store proves that the two first
 * units were concurrent, nothing about the rest. An author may well have typed more of the run
 * after the other side's text had arrived.
 */
export interface Tie {
  /** The item that ended up on the left: the lower client id. Its first unit competed. */
  readonly left: StoreItem;
  /**
   * The decisive item: placed to the right of {@link left} by the client-id rule. Its first unit
   * (`right.client:right.clock`) is the one that competed.
   */
  readonly right: StoreItem;
  readonly origin: StructId | null;
  readonly rightOrigin: StructId | null;
  /** Items holding the shared origins (for context), when the store still has them. */
  readonly originItem: StoreItem | undefined;
  readonly rightOriginItem: StoreItem | undefined;
}

const originKey = (id: StructId | null) => (id ? `${id.client}:${id.clock}` : '∅');

/**
 * Every pair of neighbouring competitors (same parent, same left and right origin, different
 * authors) in document order. `items` must be in document order, as {@link walkItems} gives them;
 * pass only the items that are shown, so that every tie found can be pointed at. Linear in the
 * number of items; origins are looked up through an index built only when there are ties.
 */
export function findTies(items: readonly StoreItem[]): Tie[] {
  const groups = new Map<string, StoreItem[]>();
  for (const item of items) {
    const key = `${item.parent}|${originKey(item.origin)}|${originKey(item.rightOrigin)}`;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  const ties: Tie[] = [];
  let index: ItemIndex | undefined;
  const lookup = (id: StructId | null) => {
    if (!id) return undefined;
    index ??= indexItems(items);
    return itemAt(index, id);
  };
  for (const group of groups.values()) {
    for (let at = 1; at < group.length; at++) {
      const left = group[at - 1] as StoreItem;
      const right = group[at] as StoreItem;
      // The same author never competes with itself, and an order that contradicts the rule is
      // not something this explanation can account for.
      if (left.client === right.client || left.client > right.client) continue;
      if (!sameId(left.origin, right.origin) || !sameId(left.rightOrigin, right.rightOrigin)) {
        continue;
      }
      ties.push({
        left,
        right,
        origin: left.origin,
        rightOrigin: left.rightOrigin,
        originItem: lookup(left.origin),
        rightOriginItem: lookup(left.rightOrigin),
      });
    }
  }
  if (ties.length < 2) return ties;
  const position = new Map(items.map((item, at) => [item, at]));
  return ties.sort((a, b) => (position.get(a.right) ?? 0) - (position.get(b.right) ?? 0));
}

/**
 * The tie to explain: the last one in document order whose items are both still visible, or
 * else the last one.
 */
export function decisiveTie(ties: readonly Tie[]): Tie | undefined {
  const visible = ties.filter((tie) => !tie.left.deleted && !tie.right.deleted);
  return visible.at(-1) ?? ties.at(-1);
}
