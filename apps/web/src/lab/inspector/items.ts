import { CONTENT_FIELD } from '@mergeline/editor';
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

/**
 * Walks the struct store behind the document's content (default: the editor's fragment) in
 * document order, tombstones included: it follows each type's linked list of items rather than
 * its visible children. Attributes are left out.
 */
export function walkItems(doc: Y.Doc, field = CONTENT_FIELD): ItemWalk {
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
  visit(doc.getXmlFragment(field) as Y.AbstractType<unknown>, field, [], false);
  return { items, blocks };
}

/** The item that holds the unit `id`, if the walk saw it. */
export function itemAt(items: readonly StoreItem[], id: StructId): StoreItem | undefined {
  return items.find(
    (item) =>
      item.client === id.client && id.clock >= item.clock && id.clock < item.clock + item.length,
  );
}
