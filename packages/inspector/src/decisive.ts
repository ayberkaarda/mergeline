import { sameId, type StructId } from './ids';
import { itemAt, type StoreItem } from './items';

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
 */
export interface Tie {
  /** The item that ended up on the left: the lower client id. */
  readonly left: StoreItem;
  /** The decisive item: placed to the right of {@link left} by the client-id rule. */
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
 * authors) in document order. `items` must be in document order, as {@link walkItems} gives them.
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
  const position = new Map(items.map((item, index) => [item, index]));
  for (const group of groups.values()) {
    for (let index = 1; index < group.length; index++) {
      const left = group[index - 1] as StoreItem;
      const right = group[index] as StoreItem;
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
        originItem: left.origin ? itemAt(items, left.origin) : undefined,
        rightOriginItem: left.rightOrigin ? itemAt(items, left.rightOrigin) : undefined,
      });
    }
  }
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
