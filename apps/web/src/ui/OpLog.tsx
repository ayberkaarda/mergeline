import { memo, type ReactNode } from 'react';
import { ClientChip, type ClientSlot } from './ClientChip';
import { cx } from './cx';
import { StatusPill } from './StatusPill';

export type OpKind = 'ins' | 'del' | 'net';
/**
 * `queued`: made here, not yet in the relay's state · `onRelay`: made here and present in the
 * relay's state (not necessarily acknowledged to this client yet) · `applied`: received and
 * integrated · `stored`: committed by the relay · `local`: an event on this client (cable) ·
 * `done`: finished.
 */
export type OpState = 'applied' | 'done' | 'local' | 'onRelay' | 'queued' | 'stored';

const STATE_TEXT: Record<OpState, string> = {
  applied: 'applied',
  done: 'done',
  local: 'local',
  onRelay: 'on relay',
  queued: 'queued',
  stored: 'stored',
};

export interface OpLogEntry {
  /** Sequence number in the log. */
  readonly seq: number;
  /** Time relative to the scenario start, already formatted (`+0`, `+4.2s`). */
  readonly time: string;
  /** Who performed it; left out when that is not known (shown as a dash). */
  readonly slot?: ClientSlot | undefined;
  /** Chip letter when it is not the slot's, e.g. for a client that has left. */
  readonly letter?: string | undefined;
  /** Spoken name of the author; defaults to `Client <slot>`. */
  readonly author?: string | undefined;
  readonly kind: OpKind;
  /** Item id range, e.g. `A:27–33`; for `net` rows the message summary. */
  readonly id: string;
  /** Inserted or deleted text. Spaces render as visible middle dots. */
  readonly content?: string | undefined;
  /** The content names a node of the document tree (`<paragraph>`), not text. */
  readonly node?: boolean | undefined;
  /** Left and right origins, e.g. `A:8` and `A:9`. */
  readonly origin?: { readonly left?: string; readonly right?: string } | undefined;
  readonly state: OpState;
  /** Wording of the state cell when it says more than the state, e.g. `from A`. */
  readonly stateText?: string | undefined;
}

/** Shows spaces as `·` so inserted whitespace is visible. */
export function visibleSpaces(text: string): ReactNode[] {
  return text.split(' ').flatMap((part, index) =>
    index === 0
      ? [part]
      : [
          <span key={index} className="ml-sp">
            <span aria-hidden="true">·</span>
            <span className="ml-visually-hidden"> </span>
          </span>,
          part,
        ],
  );
}

export function OpKindTag({ kind }: { readonly kind: OpKind }) {
  return (
    <span
      className={cx('ml-kind', kind === 'del' && 'ml-kind--del', kind === 'net' && 'ml-kind--sync')}
    >
      {kind}
    </span>
  );
}

export interface OpLogRowProps {
  readonly entry: OpLogEntry;
  readonly selected?: boolean | undefined;
  /** The one operation that decided the merge order. */
  readonly decisive?: boolean | undefined;
  /** Freshly arrived: the accent tint fades out once. */
  readonly fresh?: boolean | undefined;
  readonly onSelect?: ((seq: number) => void) | undefined;
}

export const OpLogRow = memo(function OpLogRow({
  entry,
  selected,
  decisive,
  fresh,
  onSelect,
}: OpLogRowProps) {
  const isNet = entry.kind === 'net';
  return (
    <tr
      data-selected={selected || undefined}
      data-decisive={decisive || undefined}
      data-new={fresh || undefined}
      aria-current={selected || undefined}
      tabIndex={onSelect ? 0 : undefined}
      onClick={onSelect ? () => onSelect(entry.seq) : undefined}
      onKeyDown={
        onSelect
          ? (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              onSelect(entry.seq);
            }
          : undefined
      }
    >
      <td className="ml-num">{entry.seq}</td>
      <td className="ml-faint">{entry.time}</td>
      <td>
        {entry.slot ? (
          <ClientChip
            slot={entry.slot}
            letter={entry.letter}
            size="sm"
            name={entry.author ?? `Client ${entry.slot.toUpperCase()}`}
          />
        ) : (
          <span className="ml-faint" title="Not recorded in the update">
            –
          </span>
        )}
      </td>
      <td>
        <OpKindTag kind={entry.kind} />
      </td>
      {isNet ? (
        <td colSpan={3} className="ml-muted">
          {entry.id}
        </td>
      ) : (
        <>
          <td>{entry.id}</td>
          <td className="ml-content">
            {entry.content === undefined ? (
              '–'
            ) : entry.node ? (
              <span className="ml-muted">{entry.content}</span>
            ) : (
              <>"{visibleSpaces(entry.content)}"</>
            )}
          </td>
          <td className="ml-origin">
            {entry.origin ? (
              <>
                ◂ <b>{entry.origin.left ?? '–'}</b> <b>{entry.origin.right ?? '–'}</b> ▸
              </>
            ) : (
              '–'
            )}
          </td>
        </>
      )}
      <td>
        {entry.state === 'queued' ? (
          <StatusPill tone="wait" plain>
            {entry.stateText ?? 'queued'}
          </StatusPill>
        ) : (
          <span className="ml-quiet">{entry.stateText ?? STATE_TEXT[entry.state]}</span>
        )}
      </td>
    </tr>
  );
});

export interface OpLogTableProps {
  readonly entries: readonly OpLogEntry[];
  readonly selected?: number | undefined;
  readonly decisive?: number | undefined;
  readonly fresh?: ReadonlySet<number> | undefined;
  /** Rows numbered above this arrived while the table was open; their tint fades once. */
  readonly freshAfter?: number | undefined;
  readonly onSelect?: ((seq: number) => void) | undefined;
  readonly caption?: string | undefined;
}

/** Operation log table: one row per update, newest last. */
export function OpLogTable({
  entries,
  selected,
  decisive,
  fresh,
  freshAfter,
  onSelect,
  caption = 'Operation log',
}: OpLogTableProps) {
  return (
    <table className="ml-oplog" aria-label={caption}>
      <thead>
        <tr>
          <th scope="col" style={{ textAlign: 'right' }}>
            #
          </th>
          <th scope="col">t</th>
          <th scope="col">Client</th>
          <th scope="col">Op</th>
          <th scope="col">Id</th>
          <th scope="col">Content</th>
          <th scope="col">Origin ◂ ▸</th>
          <th scope="col">State</th>
        </tr>
      </thead>
      <tbody>
        {entries.map((entry) => (
          <OpLogRow
            key={entry.seq}
            entry={entry}
            selected={entry.seq === selected}
            decisive={entry.seq === decisive}
            fresh={fresh?.has(entry.seq) || (freshAfter !== undefined && entry.seq > freshAfter)}
            onSelect={onSelect}
          />
        ))}
      </tbody>
    </table>
  );
}
