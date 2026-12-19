import type { CrdtItem, ItemId } from '@mergeline/crdt-wasm';
import type { Block } from '../content';

/** Marker of a list item in the plain-text engine. */
export const BULLET = '• ';

/** A scenario's starting content as plain text: one line per heading, paragraph and list item. */
export function blocksToText(blocks: readonly Block[]): string {
  return blocks
    .flatMap((block) =>
      block.kind === 'bullets' ? block.items.map((item) => `${BULLET}${item}`) : [block.text],
    )
    .join('\n');
}

/** The smallest single replacement that turns `before` into `after`. */
export interface TextChange {
  readonly at: number;
  readonly removed: number;
  readonly inserted: string;
}

/**
 * Where the field's own edit happened, for texts where several replacements give the same result
 * (typing `a` into `aa` could be an insert at 0, 1 or 2).
 */
export interface EditHint {
  /** Selection start before the edit: typing and forward deletion start there, backspace before. */
  readonly from?: number | undefined;
  /** Caret after the edit: the inserted text ends there. */
  readonly caret?: number | undefined;
}

/**
 * Common prefix and suffix diff: what one edit in a text field changed. Without a `hint` the
 * longest common prefix is taken; with one, the replacement that matches where the user edited.
 */
export function diffText(
  before: string,
  after: string,
  hint: EditHint = {},
): TextChange | undefined {
  if (before === after) return undefined;
  const shortest = Math.min(before.length, after.length);
  const sameAt = (offset: number) => before.charCodeAt(offset) === after.charCodeAt(offset);
  const sameFromEnd = (back: number) =>
    before.charCodeAt(before.length - 1 - back) === after.charCodeAt(after.length - 1 - back);
  let start = 0;
  let end = 0;
  if (hint.caret === undefined) {
    while (start < Math.min(shortest, hint.from ?? Infinity) && sameAt(start)) start++;
    while (end < shortest - start && sameFromEnd(end)) end++;
  } else {
    // The inserted text ends at the caret, and the edit starts no later than the selection did.
    while (end < Math.min(shortest, after.length - hint.caret) && sameFromEnd(end)) end++;
    const maxStart = Math.min(shortest - end, hint.from ?? Infinity, hint.caret);
    while (start < maxStart && sameAt(start)) start++;
  }
  return {
    at: start,
    removed: before.length - start - end,
    inserted: after.slice(start, after.length - end),
  };
}

/** Where a caret at `offset` ends up after `change`: before it, it stays; after it, it shifts. */
export function mapOffset(offset: number, change: TextChange | undefined): number {
  if (!change || offset <= change.at) return offset;
  if (offset >= change.at + change.removed) {
    return offset - change.removed + change.inserted.length;
  }
  return change.at + change.inserted.length;
}

export const sameId = (a: ItemId | null, b: ItemId | null): boolean =>
  a === b || (a !== null && b !== null && a.replica === b.replica && a.seq === b.seq);

/**
 * Visible offset just after `anchor` (an item, possibly deleted since), or 0 for the start of
 * the text. Undefined when the document does not hold the anchor.
 */
export function offsetAfter(items: readonly CrdtItem[], anchor: ItemId | null): number | undefined {
  if (anchor === null) return 0;
  let visible = 0;
  for (const item of items) {
    if (!item.deleted) visible++;
    if (sameId(item.id, anchor)) return visible;
  }
  return undefined;
}

/** The visible item at `offset`. */
export function visibleAt(items: readonly CrdtItem[], offset: number): CrdtItem | undefined {
  let visible = 0;
  for (const item of items) {
    if (item.deleted) continue;
    if (visible === offset) return item;
    visible++;
  }
  return undefined;
}

/** Start offset and length of the line that contains `needle`, with its line break. */
export function lineOf(text: string, needle: string): { start: number; length: number } {
  const at = text.indexOf(needle);
  if (at < 0) throw new Error(`Text not found: ${needle}`);
  const start = text.lastIndexOf('\n', at) + 1;
  const newline = text.indexOf('\n', at);
  if (newline >= 0) return { start, length: newline + 1 - start };
  // The last line takes the break before it, so no empty line is left behind.
  return start > 0
    ? { start: start - 1, length: text.length - start + 1 }
    : { start, length: text.length };
}
