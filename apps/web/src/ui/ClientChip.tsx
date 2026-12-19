import { cx } from './cx';

/** Replica colour slot. The letter always accompanies the colour. */
export type ClientSlot = 'a' | 'b' | 'c' | 'd';

export const CLIENT_SLOTS: readonly ClientSlot[] = ['a', 'b', 'c', 'd'];

/** Class that sets `--c` and `--c-soft` for any component drawn in a replica's colour. */
export const clientClass = (slot: ClientSlot) => `ml-c-${slot}`;

/** Slot for the n-th replica (0-based), cycling through the four colours. */
export const slotAt = (index: number): ClientSlot =>
  CLIENT_SLOTS[((index % CLIENT_SLOTS.length) + CLIENT_SLOTS.length) % CLIENT_SLOTS.length] ?? 'a';

/** First character of a label as one code point, so an emoji or astral letter stays whole. */
const firstCharacter = (label: string) => (Array.from(label.trim())[0] ?? '').toUpperCase();

export interface ClientChipProps {
  readonly slot: ClientSlot;
  /** Letter or initial; defaults to the slot letter. */
  readonly letter?: string | undefined;
  /** Full name for assistive technology and the tooltip, e.g. `Client A` or `Mira`. */
  readonly name?: string | undefined;
  readonly size?: 'md' | 'sm' | undefined;
  /** Known but not present right now. */
  readonly outline?: boolean | undefined;
  readonly className?: string | undefined;
}

export function ClientChip({
  slot,
  letter,
  name,
  size = 'md',
  outline,
  className,
}: ClientChipProps) {
  return (
    <span
      className={cx(
        'ml-client',
        clientClass(slot),
        size === 'sm' && 'ml-client--sm',
        outline && 'ml-client--outline',
        className,
      )}
      role={name ? 'img' : undefined}
      aria-label={name}
      aria-hidden={name ? undefined : true}
      title={name}
    >
      {firstCharacter(letter ?? slot)}
    </span>
  );
}

export interface FaceItem {
  readonly id: string;
  readonly slot: ClientSlot;
  readonly name: string;
  readonly absent?: boolean | undefined;
}

/** Overlapping stack of collaborators' faces. */
export function ClientFaces({
  people,
  size = 'md',
  label = 'People in this document',
}: {
  readonly people: readonly FaceItem[];
  readonly size?: 'md' | 'sm' | undefined;
  readonly label?: string | undefined;
}) {
  if (people.length === 0) return null;
  return (
    <span className="ml-faces" role="group" aria-label={label}>
      {people.map((person) => (
        <ClientChip
          key={person.id}
          slot={person.slot}
          letter={person.name}
          name={person.absent ? `${person.name} (away)` : person.name}
          size={size}
          outline={person.absent}
        />
      ))}
    </span>
  );
}
