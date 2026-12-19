import type { ClientSlot } from './ClientChip';
import { clientClass } from './ClientChip';
import { cx } from './cx';
import { visibleSpaces } from './OpLog';

export type ItemVariant = 'default' | 'tombstone' | 'decisive' | 'pending';

export interface ItemChipProps {
  readonly slot: ClientSlot;
  /** Item content; spaces show as `·`. */
  readonly text: string;
  /** Id range, e.g. `B:0–6`. */
  readonly id: string;
  readonly origin?: { readonly left?: string; readonly right?: string } | undefined;
  /** Exactly one item per view may be decisive. */
  readonly variant?: ItemVariant | undefined;
}

/** One CRDT item (a run of inserted text) with its author, id range and origins. */
export function ItemChip({ slot, text, id, origin, variant = 'default' }: ItemChipProps) {
  return (
    <span
      className={cx(
        'ml-item',
        clientClass(slot),
        variant === 'tombstone' && 'ml-item--tomb',
        variant === 'decisive' && 'ml-item--decisive',
        variant === 'pending' && 'ml-item--pending',
      )}
      data-variant={variant}
    >
      <span className="ml-item__text">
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
