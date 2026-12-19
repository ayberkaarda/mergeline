import type { ClientSlot } from './ClientChip';
import { clientClass } from './ClientChip';
import { cx } from './cx';
import { visibleSpaces } from './OpLog';

/** `tombstone`: deleted, kept for its id · `pending`: not on the relay yet. */
export type ItemVariant = 'default' | 'tombstone' | 'pending';

export interface ItemChipProps {
  readonly slot: ClientSlot;
  /** Item content; spaces show as `·`. */
  readonly text: string;
  /** Id range, e.g. `B:0–6`. */
  readonly id: string;
  readonly origin?: { readonly left?: string; readonly right?: string } | undefined;
  readonly variant?: ItemVariant | undefined;
  /**
   * The item the client-id rule placed (at most one per view). Independent of the variant: a
   * decisive item that was deleted later still shows as a tombstone.
   */
  readonly decisive?: boolean | undefined;
}

/** One CRDT item (a run of inserted text) with its author, id range and origins. */
export function ItemChip({
  slot,
  text,
  id,
  origin,
  variant = 'default',
  decisive = false,
}: ItemChipProps) {
  return (
    <span
      className={cx(
        'ml-item',
        clientClass(slot),
        variant === 'tombstone' && 'ml-item--tomb',
        variant === 'pending' && 'ml-item--pending',
        decisive && 'ml-item--decisive',
      )}
      data-variant={variant}
      data-decisive={decisive || undefined}
    >
      <span className="ml-item__text">
        {decisive && <span className="ml-visually-hidden">Decisive item: </span>}
        {variant === 'tombstone' && <span className="ml-visually-hidden">Deleted: </span>}
        {visibleSpaces(text)}
      </span>
      <span className="ml-item__id">{id}</span>
      {origin && (
        <span className="ml-origins">
          <span>◂ {origin.left ?? '–'}</span>
          <span>{origin.right ?? '–'} ▸</span>
        </span>
      )}
    </span>
  );
}
