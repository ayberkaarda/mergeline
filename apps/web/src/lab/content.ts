import { CONTENT_FIELD } from '@mergeline/editor';
import * as Y from 'yjs';

/** Starting content of a lab document, in the editor's schema. */
export type Block =
  | { readonly kind: 'heading'; readonly text: string }
  | { readonly kind: 'paragraph'; readonly text: string }
  | { readonly kind: 'bullets'; readonly items: readonly string[] };

function textBlock(name: string, text: string): Y.XmlElement {
  const element = new Y.XmlElement(name);
  element.insert(0, [new Y.XmlText(text)]);
  return element;
}

function listItem(text: string): Y.XmlElement {
  const item = new Y.XmlElement('listItem');
  item.insert(0, [textBlock('paragraph', text)]);
  return item;
}

function element(block: Block): Y.XmlElement {
  switch (block.kind) {
    case 'heading': {
      const heading = textBlock('heading', block.text);
      heading.setAttribute('level', 1 as unknown as string);
      return heading;
    }
    case 'paragraph':
      return textBlock('paragraph', block.text);
    case 'bullets': {
      const list = new Y.XmlElement('bulletList');
      list.insert(
        0,
        block.items.map((item) => listItem(item)),
      );
      return list;
    }
  }
}

/** Writes `blocks` as the document's content (appended after anything already there). */
export function writeBlocks(doc: Y.Doc, blocks: readonly Block[]): void {
  const fragment = doc.getXmlFragment(CONTENT_FIELD);
  doc.transact(() => {
    fragment.insert(fragment.length, blocks.map(element));
  });
}

/** Every text node of the content, in document order. */
export function textNodes(doc: Y.Doc): Y.XmlText[] {
  const nodes: Y.XmlText[] = [];
  const visit = (type: Y.XmlFragment | Y.XmlElement) => {
    for (const child of type.toArray()) {
      if (child instanceof Y.XmlText) nodes.push(child);
      else if (child instanceof Y.XmlElement) visit(child);
    }
  };
  visit(doc.getXmlFragment(CONTENT_FIELD));
  return nodes;
}

/** Characters of a text node without formatting. */
export function plain(text: Y.XmlText): string {
  return (text.toDelta() as { insert?: unknown }[])
    .map((op) => (typeof op.insert === 'string' ? op.insert : ''))
    .join('');
}

export interface TextSpot {
  readonly text: Y.XmlText;
  readonly index: number;
}

/** Where `needle` starts (or ends) in the first text node that contains it. */
export function locate(doc: Y.Doc, needle: string, edge: 'start' | 'end' = 'start'): TextSpot {
  for (const text of textNodes(doc)) {
    const at = plain(text).indexOf(needle);
    if (at >= 0) return { text, index: edge === 'start' ? at : at + needle.length };
  }
  throw new Error(`Text not found: ${needle}`);
}

/** The block (list item or top-level block) whose text contains `needle`. */
function blockOf(doc: Y.Doc, needle: string): Y.XmlElement {
  const { text } = locate(doc, needle);
  let node: Y.XmlElement | Y.XmlText = text;
  let block: Y.XmlElement | undefined;
  while (node.parent instanceof Y.XmlElement) {
    node = node.parent;
    block = node;
    if (node.nodeName === 'listItem') return node;
  }
  if (!block) throw new Error(`No block around: ${needle}`);
  return block;
}

function indexIn(parent: Y.XmlElement | Y.XmlFragment, child: Y.XmlElement): number {
  return parent.toArray().indexOf(child);
}

/** Removes the list item or block that contains `needle`. */
export function deleteBlock(doc: Y.Doc, needle: string): void {
  const block = blockOf(doc, needle);
  const parent = block.parent as Y.XmlElement | Y.XmlFragment;
  parent.delete(indexIn(parent, block), 1);
}

/** Adds a list item after the one that contains `needle`; returns its (empty) text node. */
export function addListItemAfter(doc: Y.Doc, needle: string): Y.XmlText {
  const item = blockOf(doc, needle);
  const parent = item.parent as Y.XmlElement;
  const created = listItem('');
  parent.insert(indexIn(parent, item) + 1, [created]);
  return (created.get(0) as Y.XmlElement).get(0) as Y.XmlText;
}
