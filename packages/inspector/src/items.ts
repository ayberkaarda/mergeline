import * as Y from 'yjs';
import type { StructId } from './ids';
import { type ContentKind, describeContent } from './oplog';

/** One struct of the document's item list, as the store holds it. */
export interface StoreItem {
  readonly client: number;
  readonly clock: number;
  readonly length: number;
  /** Printable content; `null` once the store has collected it (only its length is left). */
  readonly content: string | null;
  readonly contentKind: ContentKind;
  /** Left origin: the unit this item was inserted after, `null` at the start of its parent. */
  readonly origin: StructId | null;
  /** Right origin: the unit it was inserted before, `null` at the end of its parent. */
  readonly rightOrigin: StructId | null;
  /** A tombstone: deleted, but kept so that later inserts can still find their origins. */
  readonly deleted: boolean;
  /** Identifies the parent type; items are only ever ordered against siblings. */
  readonly parent: string;
}

/** The items of one text node, under the elements that contain it. */
export interface ItemBlock {
  readonly key: string;
  /** Element names from the top, e.g. `["bulletList", "listItem", "paragraph"]`. */
  readonly path: readonly string[];
  /** The text node or one of its elements was deleted. */
  readonly deleted: boolean;
  readonly items: readonly StoreItem[];
}

export interface ItemWalk {
  /** Every item of the content in document order, elements and text alike. */
  readonly items: readonly StoreItem[];
  /** Text items grouped by text node, in document order. */
  readonly blocks: readonly ItemBlock[];
}

function toStoreItem(item: Y.Item, parent: string): StoreItem {
  const { content, kind } = describeContent(item);
  return {
    client: item.id.client,
    clock: item.id.clock,
    length: item.length,
    content,
    contentKind: kind,
    origin: item.origin ? { client: item.origin.client, clock: item.origin.clock } : null,
    rightOrigin: item.rightOrigin
      ? { client: item.rightOrigin.client, clock: item.rightOrigin.clock }
      : null,
    deleted: item.deleted,
    parent,
  };
}

const keyOf = (item: Y.Item) => `${item.id.client}:${item.id.clock}`;

/** Parent key of the items directly under the root type. */
export const ROOT_PARENT = 'root';

/**
 * Walks the struct store behind a root type (e.g. the editor's XML fragment) in document order,
 * tombstones included: it follows each type's linked list of items rather than its visible
 * children, and descends into nested elements. Attributes are left out.
 */
export function walkItems<Event>(root: Y.AbstractType<Event>): ItemWalk {
  const items: StoreItem[] = [];
  const blocks: ItemBlock[] = [];
  const visit = (
    type: Y.AbstractType<unknown>,
    parent: string,
    path: readonly string[],
    deleted: boolean,
  ) => {
    const isText = type instanceof Y.XmlText || type instanceof Y.Text;
    const own: StoreItem[] = [];
    for (let item = type._start; item !== null; item = item.right) {
      const stored = toStoreItem(item, parent);
      items.push(stored);
      if (isText) own.push(stored);
      const content = item.content;
      if (content instanceof Y.ContentType) {
        const child = content.type as Y.AbstractType<unknown>;
        const name = child instanceof Y.XmlElement ? [...path, child.nodeName] : path;
        visit(child, keyOf(item), name, deleted || item.deleted);
      }
    }
    if (isText) blocks.push({ key: parent, path, deleted, items: own });
  };
  visit(root as Y.AbstractType<unknown>, ROOT_PARENT, [], false);
  return { items, blocks };
}

/** Items per client, sorted by clock, for finding the item that holds a unit. */
export type ItemIndex = ReadonlyMap<number, readonly StoreItem[]>;

export function indexItems(items: readonly StoreItem[]): ItemIndex {
  const index = new Map<number, StoreItem[]>();
  for (const item of items) {
    const list = index.get(item.client);
    if (list) list.push(item);
    else index.set(item.client, [item]);
  }
  for (const list of index.values()) list.sort((a, b) => a.clock - b.clock);
  return index;
}

/** The item that holds the unit `id`, if the walk saw it: a binary search in the index. */
export function itemAt(index: ItemIndex, id: StructId): StoreItem | undefined {
  const list = index.get(id.client);
  if (!list) return undefined;
  let low = 0;
  let high = list.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const item = list[middle] as StoreItem;
    if (id.clock < item.clock) high = middle - 1;
    else if (id.clock >= item.clock + item.length) low = middle + 1;
    else return item;
  }
  return undefined;
}

/**
 * Number of text items {@link walkItems} would list in its blocks, counted without building them:
 * cheap enough for a tab count while another tab is open.
 */
export function countTextItems<Event>(root: Y.AbstractType<Event>): number {
  let count = 0;
  const visit = (type: Y.AbstractType<unknown>) => {
    const isText = type instanceof Y.XmlText || type instanceof Y.Text;
    for (let item = type._start; item !== null; item = item.right) {
      if (isText) count++;
      if (item.content instanceof Y.ContentType) {
        visit(item.content.type as Y.AbstractType<unknown>);
      }
    }
  };
  visit(root as Y.AbstractType<unknown>);
  return count;
}
