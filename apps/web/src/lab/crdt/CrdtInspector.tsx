import type { CrdtItem, ItemId } from '@mergeline/crdt-wasm';
import { useId, useState } from 'react';
import {
  Button,
  ClockVector,
  type ClockEntry,
  type ClientSlot,
  Icon,
  ItemChip,
  type ItemVariant,
  Segmented,
  TabPanel,
  Tabs,
} from '../../ui';
import type { CrdtLabSnapshot, VectorEntry } from './session';
import { sameId } from './text';

type TabKey = 'items' | 'clocks';
type PartyKey = ClientSlot | 'relay';

const TAB_LABELS: Record<TabKey, string> = { items: 'Items', clocks: 'Clocks' };
const TAB_ORDER: readonly TabKey[] = ['items', 'clocks'];

/** Shown where the Yjs inspector has tabs this engine cannot fill. */
const MISSING_TABS =
  'Op log and Delete set read Yjs internals; the Mergeline engine shows its items and state vectors.';

/** A run of items: one author, consecutive counters, each item typed right after the last. */
interface ItemRun {
  readonly first: CrdtItem;
  readonly last: CrdtItem;
  readonly text: string;
  readonly deleted: boolean;
}

/** Groups items into runs, the way Yjs groups characters into items, and splits at lines. */
export function itemRuns(items: readonly CrdtItem[]): ItemRun[][] {
  const lines: ItemRun[][] = [[]];
  let run: { first: CrdtItem; last: CrdtItem; text: string; deleted: boolean } | undefined;
  const close = () => {
    if (run) lines.at(-1)?.push(run);
    run = undefined;
  };
  for (const item of items) {
    const extends_ =
      run !== undefined &&
      run.deleted === item.deleted &&
      run.last.id.replica === item.id.replica &&
      run.last.id.seq + 1 === item.id.seq &&
      sameId(item.originLeft, run.last.id);
    if (run && extends_) {
      run.last = item;
      run.text += item.content;
    } else {
      close();
      run = { first: item, last: item, text: item.content, deleted: item.deleted };
    }
    if (item.content === '\n' && !item.deleted) {
      close();
      lines.push([]);
    }
  }
  close();
  return lines.filter((line) => line.length > 0);
}

export interface CrdtInspectorProps {
  readonly snapshot: CrdtLabSnapshot;
  readonly compact: boolean;
}

/**
 * The inspector for the Mergeline engine: every item in document order with its id, origins and
 * tombstone flag, read from the WebAssembly document, and the state vectors of every party.
 */
export function CrdtInspector({ snapshot, compact }: CrdtInspectorProps) {
  const [tab, setTab] = useState<TabKey>('items');
  const [followChoice, setFollow] = useState<PartyKey>('a');
  const [openChoice, setOpen] = useState<{ compact: boolean; open: boolean } | null>(null);
  const open = openChoice?.compact === compact ? openChoice.open : !compact;
  const idPrefix = useId();
  const bodyId = `${idPrefix}-body`;

  const slots = snapshot.replicas.map((replica) => replica.replica.slot);
  const follow: PartyKey =
    followChoice === 'relay' || slots.includes(followChoice) ? followChoice : 'a';
  const followed = snapshot.replicas.find((replica) => replica.replica.slot === follow);
  const items = follow === 'relay' ? snapshot.relay.items : (followed?.items ?? []);
  const name = follow === 'relay' ? 'the relay' : (followed?.replica.name ?? '');

  if (!open) {
    return (
      <section className="sc-dockbar lab-dockbar" aria-label="Inspector">
        <Icon name="inspect" />
        <h2 className="lab-dockbar__title">Inspector</h2>
        {TAB_ORDER.map((key) => (
          <button
            key={key}
            type="button"
            className="lab-dockbar__tab"
            onClick={() => {
              setTab(key);
              setOpen({ compact, open: true });
            }}
          >
            {TAB_LABELS[key]}
          </button>
        ))}
        <span className="sc-spacer" />
        <button
          type="button"
          className="lab-dockbar__toggle"
          aria-expanded="false"
          onClick={() => setOpen({ compact, open: true })}
        >
          Expand
          <Icon name="chevronUp" size="sm" />
        </button>
      </section>
    );
  }

  const tabs = TAB_ORDER.map((key) => ({
    id: key,
    label: TAB_LABELS[key],
    count: key === 'items' ? items.length : undefined,
  }));
  const followOptions = [
    ...slots.map((slot) => ({
      value: slot as PartyKey,
      label: slot.toUpperCase(),
      name: `Client ${slot.toUpperCase()}`,
    })),
    { value: 'relay' as PartyKey, label: 'Relay', name: 'Relay' },
  ];

  return (
    <section className="sc-dock lab-dock" aria-label="Inspector">
      <div className="sc-dock__head lab-dock__head">
        <Tabs label="Inspector" tabs={tabs} selected={tab} onSelect={setTab} idPrefix={idPrefix} />
        <span className="lab-dock__follow" aria-hidden="true">
          Follow
        </span>
        <Segmented
          label="Follow"
          mode="radio"
          options={followOptions}
          value={follow}
          onChange={setFollow}
        />
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          icon="chevronDown"
          aria-label="Collapse inspector"
          aria-expanded="true"
          aria-controls={bodyId}
          onClick={() => setOpen({ compact, open: false })}
        />
      </div>
      <div className="sc-dock__body lab-dock__body--plain" id={bodyId}>
        <TabPanel
          idPrefix={idPrefix}
          id="items"
          selected={tab === 'items'}
          className="sc-dock__main lab-dock__main"
        >
          <ItemsPanel snapshot={snapshot} items={items} name={name} follow={follow} />
        </TabPanel>
        <TabPanel
          idPrefix={idPrefix}
          id="clocks"
          selected={tab === 'clocks'}
          className="sc-dock__main lab-dock__main"
        >
          <ClocksPanel snapshot={snapshot} follow={follow} />
        </TabPanel>
      </div>
    </section>
  );
}

function useLabels(snapshot: CrdtLabSnapshot) {
  const byReplica = new Map(
    snapshot.replicas.map((replica) => [replica.replica.clientId, replica.replica]),
  );
  const letter = (replica: number) => byReplica.get(replica)?.letter ?? String(replica);
  const idText = (id: ItemId | null) => (id ? `${letter(id.replica)}:${id.seq}` : '–');
  const slot = (replica: number): ClientSlot => byReplica.get(replica)?.slot ?? 'a';
  return { letter, idText, slot };
}

function ItemsPanel({
  snapshot,
  items,
  name,
  follow,
}: {
  readonly snapshot: CrdtLabSnapshot;
  readonly items: readonly CrdtItem[];
  readonly name: string;
  readonly follow: PartyKey;
}) {
  const { letter, idText, slot } = useLabels(snapshot);
  const lines = itemRuns(items);
  const tombstones = items.filter((item) => item.deleted).length;
  const relayHas = new Map(
    snapshot.relay.vector.map((entry) => [
      snapshot.replicas.find((replica) => replica.replica.letter === entry.label)?.replica
        .clientId ?? Number(entry.label),
      entry.clock,
    ]),
  );
  const variantOf = (run: ItemRun): ItemVariant => {
    if (run.deleted) return 'tombstone';
    if (follow !== 'relay' && (relayHas.get(run.last.id.replica) ?? 0) <= run.last.id.seq) {
      return 'pending';
    }
    return 'default';
  };
  return (
    <div className="lab-dock__scroll lab-items">
      <p className="lab-dock__empty">
        One item per UTF-16 code unit, shown here in runs typed one after another. Each item keeps
        the ids of its left and right neighbours at the time it was typed; concurrent inserts
        between the same neighbours are ordered by FugueMax, by position and then replica id, so
        runs typed at one place never interleave. {MISSING_TABS}
      </p>
      <h3 className="sc-h">
        Document order in {name} · {items.length} {items.length === 1 ? 'item' : 'items'},{' '}
        {tombstones} {tombstones === 1 ? 'tombstone' : 'tombstones'}
      </h3>
      <ol className="lab-blocks">
        {lines.map((line, index) => (
          <li key={`${line[0]?.first.id.replica}:${line[0]?.first.id.seq}`} className="lab-block">
            <span className="lab-block__name">Line {index + 1}</span>
            <ul className="lab-block__items">
              {line.map((run) => (
                <li key={`${run.first.id.replica}:${run.first.id.seq}`}>
                  <ItemChip
                    slot={slot(run.first.id.replica)}
                    text={run.text.replaceAll('\n', '↵')}
                    id={
                      run.first === run.last
                        ? `${letter(run.first.id.replica)}:${run.first.id.seq}`
                        : `${letter(run.first.id.replica)}:${run.first.id.seq}–${run.last.id.seq}`
                    }
                    origin={{
                      left: idText(run.first.originLeft),
                      right: idText(run.first.originRight),
                    }}
                    variant={variantOf(run)}
                  />
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>
    </div>
  );
}

function ClocksPanel({
  snapshot,
  follow,
}: {
  readonly snapshot: CrdtLabSnapshot;
  readonly follow: PartyKey;
}) {
  const parties: { key: PartyKey; name: string; vector: readonly VectorEntry[] }[] = [
    ...snapshot.replicas.map((replica) => ({
      key: replica.replica.slot as PartyKey,
      name: replica.replica.name,
      vector: replica.vector,
    })),
    { key: 'relay', name: 'Relay', vector: snapshot.relay.vector },
  ];
  const best = new Map<string, number>();
  for (const party of parties) {
    for (const entry of party.vector) {
      best.set(entry.label, Math.max(best.get(entry.label) ?? 0, entry.clock));
    }
  }
  const entriesOf = (vector: readonly VectorEntry[]): ClockEntry[] =>
    vector.map((entry) => {
      const known = /^[A-D]$/.test(entry.label);
      return {
        slot: (known ? entry.label.toLowerCase() : 'a') as ClientSlot,
        letter: known ? entry.label : '?',
        name: known ? entry.label : `replica ${entry.label}`,
        outline: !known,
        id: entry.label,
        clock: entry.clock,
        behind: (best.get(entry.label) ?? 0) - entry.clock || undefined,
      };
    });
  return (
    <div className="lab-dock__scroll">
      <table className="lab-table">
        <caption className="ml-visually-hidden">State vector of every party</caption>
        <thead>
          <tr>
            <th scope="col">Party</th>
            <th scope="col">Items held from each replica</th>
          </tr>
        </thead>
        <tbody>
          {parties.map((party) => (
            <tr key={party.key} className={party.key === follow ? 'lab-kv--followed' : undefined}>
              <th scope="row">{party.name}</th>
              <td>
                <ClockVector entries={entriesOf(party.vector)} label={`${party.name} has`} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="lab-dock__note">
        A cell behind shows how many items that party is missing compared with the most advanced
        one. Deletions are not counted in a state vector: every handshake sends the full set of
        deletions, as Yjs does.
      </p>
    </div>
  );
}
