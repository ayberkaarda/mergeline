import { ClientChip, type ClientSlot } from './ClientChip';

export interface ClockEntry {
  readonly slot: ClientSlot;
  /** Replica letter shown in the chip; defaults to the slot letter. */
  readonly letter?: string | undefined;
  /** Spoken name of the client, e.g. its id when it has left; defaults to the letter. */
  readonly name?: string | undefined;
  /** A client that is known but no longer present: the chip is drawn as an outline. */
  readonly outline?: boolean | undefined;
  /** Distinguishes entries that share a slot; defaults to the slot. */
  readonly id?: string | undefined;
  /** Highest clock this replica has seen from that client. */
  readonly clock: number;
  /** How many operations it is missing compared with the most advanced replica. */
  readonly behind?: number | undefined;
}

/** State vector as a capsule of cells. Cells behind show the deficit in `wait`. */
export function ClockVector({
  entries,
  label = 'State vector',
}: {
  readonly entries: readonly ClockEntry[];
  readonly label?: string | undefined;
}) {
  const spoken = entries
    .map((entry) => {
      const who = entry.name ?? (entry.letter ?? entry.slot).toUpperCase();
      return entry.behind
        ? `${who} ${entry.clock}, ${entry.behind} behind`
        : `${who} ${entry.clock}`;
    })
    .join('; ');
  return (
    <span className="ml-clock" role="img" aria-label={`${label}: ${spoken}`}>
      {entries.map((entry) => (
        <span
          key={entry.id ?? entry.slot}
          className={entry.behind ? 'ml-clock__cell ml-clock__cell--behind' : 'ml-clock__cell'}
          data-behind={entry.behind ? entry.behind : undefined}
        >
          <ClientChip slot={entry.slot} letter={entry.letter} outline={entry.outline} />
          {entry.clock}
          {entry.behind ? <em>−{entry.behind}</em> : null}
        </span>
      ))}
    </span>
  );
}

/** Builds clock entries from per-client clocks, marking deficits against a reference vector. */
export function clockEntries(
  clocks: Readonly<Partial<Record<ClientSlot, number>>>,
  reference?: Readonly<Partial<Record<ClientSlot, number>>>,
): ClockEntry[] {
  return (Object.keys(clocks) as ClientSlot[]).sort().map((slot) => {
    const clock = clocks[slot] ?? 0;
    const target = reference?.[slot] ?? clock;
    return target > clock ? { slot, clock, behind: target - clock } : { slot, clock };
  });
}
