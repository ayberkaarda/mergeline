import { type ReactNode } from 'react';
import { cx } from '../ui';
import type { ReplayNode, Segment } from './render';

export interface ReplayDocumentProps {
  readonly nodes: readonly ReplayNode[];
  /** Colour slot class for a client, e.g. `ml-c-b`; `undefined` for clients not in the run. */
  readonly colourOf: (client: number) => string | undefined;
  readonly nameOf: (client: number) => string;
  /** Underline text in its author's colour. */
  readonly tint: boolean;
  /** Flag shown after the text the operation at the playhead inserted, e.g. `Client B · op 38`. */
  readonly flag: { readonly client: number; readonly label: string } | undefined;
}

/**
 * The replayed document, read-only. Text inserted after the starting content is underlined in
 * its author's colour; the operation at the playhead is highlighted with a flag; deleted text is
 * struck through.
 */
export function ReplayDocument({ nodes, colourOf, nameOf, tint, flag }: ReplayDocumentProps) {
  const flagAt = flag ? lastInsertedKey(nodes) : undefined;

  const deletedTitle = (by: number | undefined, cascade: boolean) =>
    by === undefined
      ? 'Deleted'
      : cascade
        ? `Removed with a block ${nameOf(by)} deleted`
        : `Deleted by ${nameOf(by)}`;

  const segment = (part: Segment, key: string): ReactNode => {
    const colour = colourOf(part.client);
    const text = formatted(part);
    if (part.deleted) {
      const by = part.deletedBy === undefined ? undefined : colourOf(part.deletedBy);
      return (
        <del
          key={key}
          className={cx('ml-ghost', part.current && by && cx('tl-now', by))}
          title={deletedTitle(part.deletedBy, part.cascade)}
        >
          {text}
        </del>
      );
    }
    if (part.seed || !colour) return <span key={key}>{text}</span>;
    const showFlag = key === flagAt;
    return (
      <span key={key}>
        <span
          className={cx(
            part.current ? 'ml-run' : tint && 'ml-run ml-run--quiet',
            (part.current || tint) && colour,
          )}
          title={`Inserted by ${nameOf(part.client)}`}
        >
          {text}
        </span>
        {showFlag && flag && (
          <span className={cx('ml-caret tl-flag', colourOf(flag.client))} aria-hidden="true">
            <span className="ml-caret__flag">{flag.label}</span>
          </span>
        )}
      </span>
    );
  };

  const render = (list: readonly ReplayNode[]): ReactNode[] =>
    list.map((node) => {
      if (node.type === 'break') return <br key={node.key} />;
      if (node.type === 'text') {
        return node.segments.map((part, index) => segment(part, `${node.key}-${index}`));
      }
      const Tag = node.tag;
      const by = node.deletedBy === undefined ? undefined : colourOf(node.deletedBy);
      return (
        <Tag
          key={node.key}
          className={cx(
            node.deleted && 'tl-gone',
            node.deleted && node.current && by && cx('tl-now', by),
          )}
          title={node.deleted ? deletedTitle(node.deletedBy, node.cascade) : undefined}
        >
          {render(node.children)}
        </Tag>
      );
    });

  return <>{render(nodes)}</>;
}

/** A segment's text inside the elements of its marks. */
function formatted(part: Segment): ReactNode {
  let node: ReactNode = part.text;
  if (part.marks.includes('italic')) node = <em>{node}</em>;
  if (part.marks.includes('bold')) node = <strong>{node}</strong>;
  return node;
}

/** Key of the last text the operation at the playhead inserted: the flag goes after it. */
function lastInsertedKey(nodes: readonly ReplayNode[]): string | undefined {
  let found: string | undefined;
  const walk = (list: readonly ReplayNode[]) => {
    for (const node of list) {
      if (node.type === 'text') {
        node.segments.forEach((part, index) => {
          if (part.current && !part.deleted && !part.seed) found = `${node.key}-${index}`;
        });
      } else if (node.type === 'block') {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return found;
}
