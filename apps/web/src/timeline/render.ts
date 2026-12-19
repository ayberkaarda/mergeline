import { CONTENT_FIELD } from '@mergeline/editor';
import * as Y from 'yjs';
import type { Replayer } from './replay';

/** A stretch of text with one author and one state. */
export interface Segment {
  readonly text: string;
  /** Who inserted it. */
  readonly client: number;
  /** Part of the starting content: not attributed. */
  readonly seed: boolean;
  /** Deleted by then; `deletedBy` names who deleted it when that is known. */
  readonly deleted: boolean;
  readonly deletedBy: number | undefined;
  /** Inserted or deleted by the operation at the playhead. */
  readonly current: boolean;
}

export type ReplayNode =
  | {
      readonly type: 'block';
      readonly key: string;
      readonly tag: BlockTag;
      /** The whole block was deleted by then. */
      readonly deleted: boolean;
      readonly deletedBy: number | undefined;
      readonly current: boolean;
      readonly children: readonly ReplayNode[];
    }
  | { readonly type: 'text'; readonly key: string; readonly segments: readonly Segment[] }
  | { readonly type: 'break'; readonly key: string };

export type BlockTag = 'h1' | 'h2' | 'h3' | 'p' | 'ul' | 'ol' | 'li' | 'blockquote' | 'pre' | 'div';

function tagOf(element: Y.XmlElement): BlockTag {
  switch (element.nodeName) {
    case 'heading': {
      const level = Number(element.getAttribute('level') ?? 1);
      return level <= 1 ? 'h1' : level === 2 ? 'h2' : 'h3';
    }
    case 'paragraph':
      return 'p';
    case 'bulletList':
      return 'ul';
    case 'orderedList':
      return 'ol';
    case 'listItem':
      return 'li';
    case 'blockquote':
      return 'blockquote';
    case 'codeBlock':
      return 'pre';
    default:
      return 'div';
  }
}

export interface ReplayTreeOptions {
  readonly replayer: Replayer;
  /** Operations applied: the playhead position. */
  readonly position: number;
  /** Keep deleted text and blocks in the tree. */
  readonly showDeleted: boolean;
}

/**
 * The replayed document as blocks of attributed text. Each unit of text knows who inserted it,
 * whether it was deleted by then and by whom, and whether the operation at the playhead made it.
 */
export function replayTree(doc: Y.Doc, options: ReplayTreeOptions): ReplayNode[] {
  const { replayer, position, showDeleted } = options;
  const current = position > 0 ? replayer.timeline.ops[position - 1] : undefined;
  const inserted = current ? replayer.summaries[position - 1]?.inserted : undefined;
  const insertedRange =
    current && inserted
      ? { client: inserted.client, from: inserted.clock, to: inserted.clock + inserted.length }
      : undefined;
  const isCurrentInsert = (client: number, clock: number) =>
    insertedRange !== undefined &&
    client === insertedRange.client &&
    clock >= insertedRange.from &&
    clock < insertedRange.to;

  const deletion = (item: Y.Item, clock: number) => {
    if (!item.deleted) return { deleted: false, by: undefined, current: false };
    const found = replayer.deleterOf(item.id.client, clock, position);
    return {
      deleted: true,
      by: found?.by,
      current: found !== undefined && found.op === position - 1,
    };
  };

  const textSegments = (text: Y.XmlText): Segment[] => {
    const segments: Segment[] = [];
    let open: { -readonly [K in keyof Segment]: Segment[K] } | undefined;
    for (let item = text._start; item !== null; item = item.right) {
      const content = item.content;
      if (!(content instanceof Y.ContentString)) continue;
      if (item.deleted && !showDeleted) continue;
      const { client, clock } = item.id;
      const seedEnd = replayer.baseline.get(client) ?? 0;
      const str = content.str;
      for (let offset = 0; offset < str.length; offset++) {
        const unit = clock + offset;
        const removed = deletion(item, unit);
        const next = {
          client,
          seed: unit < seedEnd,
          deleted: removed.deleted,
          deletedBy: removed.by,
          current: removed.deleted ? removed.current : isCurrentInsert(client, unit),
        };
        if (
          open &&
          open.client === next.client &&
          open.seed === next.seed &&
          open.deleted === next.deleted &&
          open.deletedBy === next.deletedBy &&
          open.current === next.current
        ) {
          open.text += str[offset];
        } else {
          open = { ...next, text: str[offset] ?? '' };
          segments.push(open);
        }
      }
    }
    return segments;
  };

  const visit = (parent: Y.XmlFragment | Y.XmlElement, path: string): ReplayNode[] => {
    const nodes: ReplayNode[] = [];
    for (let item = parent._start; item !== null; item = item.right) {
      const content = item.content;
      if (!(content instanceof Y.ContentType)) continue;
      if (item.deleted && !showDeleted) continue;
      const key = `${path}.${item.id.client}:${item.id.clock}`;
      const type = content.type;
      if (type instanceof Y.XmlText) {
        nodes.push({ type: 'text', key, segments: textSegments(type) });
      } else if (type instanceof Y.XmlElement) {
        if (type.nodeName === 'hardBreak') {
          nodes.push({ type: 'break', key });
        } else {
          const removed = deletion(item, item.id.clock);
          nodes.push({
            type: 'block',
            key,
            tag: tagOf(type),
            deleted: removed.deleted,
            deletedBy: removed.by,
            current: removed.current,
            children: visit(type, key),
          });
        }
      }
    }
    return nodes;
  };

  return visit(doc.getXmlFragment(CONTENT_FIELD), 'r');
}

/** Visible text of a tree (deleted text left out), one line per text block. */
export function treeText(nodes: readonly ReplayNode[]): string {
  const lines: string[] = [];
  const walk = (list: readonly ReplayNode[]) => {
    for (const node of list) {
      if (node.type === 'text') {
        lines.push(
          node.segments
            .filter((segment) => !segment.deleted)
            .map((segment) => segment.text)
            .join(''),
        );
      } else if (node.type === 'block' && !node.deleted) {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return lines.join('\n');
}
