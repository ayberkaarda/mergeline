import {
  memo,
  type ReactNode,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import * as Y from 'yjs';

/** Yjs does not export the type of a delete set; this is what `createDeleteSetFromStructStore` returns. */
type DeleteSet = ReturnType<typeof Y.createDeleteSetFromStructStore>;
import {
  Button,
  ClientChip,
  ClockVector,
  type ClockEntry,
  cx,
  Icon,
  ItemChip,
  type ItemVariant,
  OpLogTable,
  type OpLogEntry,
  Segmented,
  TabPanel,
  Tabs,
  visibleSpaces,
} from '../ui';
import {
  type ClientLabel,
  type ClockGap,
  clip,
  decisiveTie,
  deficits,
  deleteRanges,
  findTies,
  idText,
  type ItemBlock,
  type ItemWalk,
  type OpRecord,
  rangeText,
  type StateVector,
  stateVectorOf,
  type StoreItem,
  storedText,
  type StructId,
  type Tie,
  unionVector,
  vectorDelta,
  walkItems,
} from '@mergeline/inspector';
import { CONTENT_FIELD } from '@mergeline/editor';
import type { InspectorRecorder, Party, PartyKey } from './inspector/recorder';
import type { Slot } from './scenarios';

type TabKey = 'log' | 'items' | 'clocks' | 'deletes';

const TAB_LABELS: Record<TabKey, string> = {
  log: 'Op log',
  items: 'Items',
  clocks: 'Clocks',
  deletes: 'Delete set',
};
const TAB_ORDER: readonly TabKey[] = ['log', 'items', 'clocks', 'deletes'];

/** Longest content shown in an op-log cell. */
const CELL_CHARS = 56;
/** Tombstones listed per party in the side column. */
const ASIDE_TOMBS = 2;

export interface InspectorProps {
  readonly recorder: InspectorRecorder;
  /** Slots of the clients on screen, e.g. `ab`; the follow control offers them and the relay. */
  readonly slots: string;
  /** Three or four clients: the inspector starts as a collapsed bar. */
  readonly compact: boolean;
}

const noSubscription = () => () => {};

/**
 * Redraws at most once per animation frame while the inspector is open, and not at all while it
 * is collapsed.
 */
function useRecorderFrame(recorder: InspectorRecorder, active: boolean): number {
  const subscribe = useCallback(
    (onChange: () => void) => {
      let frame = 0;
      const stop = recorder.subscribe(() => {
        if (frame === 0) {
          frame = requestAnimationFrame(() => {
            frame = 0;
            onChange();
          });
        }
      });
      return () => {
        stop();
        cancelAnimationFrame(frame);
      };
    },
    [recorder],
  );
  return useSyncExternalStore(
    active ? subscribe : noSubscription,
    () => (active ? recorder.version : -1),
    () => -1,
  );
}

const isSlot = (value: string): value is Slot =>
  value === 'a' || value === 'b' || value === 'c' || value === 'd';

/** The Inspector dock under the lab: op log, items, clocks and delete set of one party. */
export const Inspector = memo(function Inspector({ recorder, slots, compact }: InspectorProps) {
  const [tab, setTab] = useState<TabKey>('log');
  const [followChoice, setFollow] = useState<PartyKey>('a');
  // An explicit choice holds for the layout it was made in; a new layout starts at its default.
  const [openChoice, setOpen] = useState<{ compact: boolean; open: boolean } | null>(null);
  const open = openChoice?.compact === compact ? openChoice.open : !compact;
  const onScreen = [...slots].filter(isSlot);
  const follow: PartyKey =
    followChoice === 'relay' || onScreen.includes(followChoice) ? followChoice : 'a';
  const idPrefix = useId();
  const bodyId = `${idPrefix}-body`;
  const version = useRecorderFrame(recorder, open);

  const setOpenHere = (next: boolean) => setOpen({ compact, open: next });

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
              setOpenHere(true);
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
          onClick={() => setOpenHere(true)}
        >
          Expand
          <Icon name="chevronUp" size="sm" />
        </button>
      </section>
    );
  }

  return (
    <OpenInspector
      recorder={recorder}
      version={version}
      tab={tab}
      onTab={setTab}
      follow={follow}
      onFollow={setFollow}
      onScreen={onScreen}
      idPrefix={idPrefix}
      bodyId={bodyId}
      onCollapse={() => setOpenHere(false)}
    />
  );
});

interface OpenInspectorProps {
  readonly recorder: InspectorRecorder;
  /** Recorder version at this frame; derived state is recomputed when it changes. */
  readonly version: number;
  readonly tab: TabKey;
  readonly onTab: (tab: TabKey) => void;
  readonly follow: PartyKey;
  readonly onFollow: (party: PartyKey) => void;
  readonly onScreen: readonly Slot[];
  readonly idPrefix: string;
  readonly bodyId: string;
  readonly onCollapse: () => void;
}

function OpenInspector({
  recorder,
  version,
  tab,
  onTab,
  follow,
  onFollow,
  onScreen,
  idPrefix,
  bodyId,
  onCollapse,
}: OpenInspectorProps) {
  const parties = recorder.parties();
  const party = parties.find((candidate) => candidate.key === follow) ?? parties[0];
  const followedRevision = recorder.revision(follow);
  const doc = party?.doc;
  const label = recorder.label;

  // The item walk feeds the Items tab, the decisive row of the op log and the tab counts; it is
  // redone only when the followed document changes.
  const walk = useMemo(
    () => (doc ? walkItems(doc.getXmlFragment(CONTENT_FIELD)) : { items: [], blocks: [] }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the revision marks doc changes
    [doc, followedRevision],
  );
  const needsTies = tab === 'log' || tab === 'items';
  const ties = useMemo(() => (needsTies ? findTies(walk.items) : []), [needsTies, walk]);
  const tie = decisiveTie(ties);

  const vectors = useMemo(
    () => new Map(parties.map((each) => [each.key, stateVectorOf(each.doc)])),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- recomputed once per drawn frame
    [version],
  );
  const textItems = walk.blocks.reduce((sum, block) => sum + block.items.length, 0);
  const deleteCount = useMemo(
    () =>
      doc ? [...deleteRanges(doc).values()].reduce((sum, ranges) => sum + ranges.length, 0) : 0,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the revision marks doc changes
    [doc, followedRevision],
  );

  const tabs = TAB_ORDER.map((key) => ({
    id: key,
    label: TAB_LABELS[key],
    count:
      key === 'log'
        ? recorder.total(follow)
        : key === 'items'
          ? textItems
          : key === 'deletes'
            ? deleteCount
            : undefined,
  }));

  const followOptions = [
    ...onScreen.map((slot) => ({
      value: slot as PartyKey,
      label: slot.toUpperCase(),
      name: `Client ${slot.toUpperCase()}`,
    })),
    { value: 'relay' as PartyKey, label: 'Relay', name: 'Relay' },
  ];

  return (
    <section className="sc-dock lab-dock" aria-label="Inspector">
      <div className="sc-dock__head lab-dock__head">
        <Tabs label="Inspector" tabs={tabs} selected={tab} onSelect={onTab} idPrefix={idPrefix} />
        <span className="lab-dock__follow" aria-hidden="true">
          Follow
        </span>
        <Segmented
          label="Follow"
          mode="radio"
          options={followOptions}
          value={follow}
          onChange={onFollow}
        />
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          icon="chevronDown"
          aria-label="Collapse inspector"
          aria-expanded="true"
          aria-controls={bodyId}
          onClick={onCollapse}
        />
      </div>
      <div className="sc-dock__body lab-dock__body" id={bodyId}>
        {party &&
          TAB_ORDER.map((key) => (
            <TabPanel
              key={key}
              idPrefix={idPrefix}
              id={key}
              selected={key === tab}
              className="sc-dock__main lab-dock__main"
            >
              {key === 'log' && (
                <OpLogPanel
                  key={party.key}
                  recorder={recorder}
                  party={party}
                  vectors={vectors}
                  tie={tie}
                  label={label}
                />
              )}
              {key === 'items' && (
                <ItemsPanel
                  recorder={recorder}
                  party={party}
                  walk={walk}
                  tie={tie}
                  ties={ties.length}
                  relay={vectors.get('relay')}
                  label={label}
                />
              )}
              {key === 'clocks' && (
                <ClocksPanel
                  recorder={recorder}
                  parties={parties}
                  party={party}
                  vectors={vectors}
                />
              )}
              {key === 'deletes' && (
                <DeletesPanel
                  recorder={recorder}
                  party={party}
                  revision={followedRevision}
                  label={label}
                />
              )}
            </TabPanel>
          ))}
        <Aside recorder={recorder} parties={parties} follow={follow} vectors={vectors} />
      </div>
    </section>
  );
}

/* Op log ------------------------------------------------------------------------------------ */

function elapsed(at: number, startedAt: number): string {
  const seconds = Math.max(0, at - startedAt) / 1000;
  return seconds < 0.05 ? '+0' : `+${seconds.toFixed(1)}s`;
}

/** Whether every unit of the range is set in the delete set. */
function deletedIn(set: DeleteSet, client: number, clock: number, length: number): boolean {
  for (let at = clock; at < clock + length; at++) {
    if (!Y.isDeleted(set, Y.createID(client, at))) return false;
  }
  return true;
}

function OpLogPanel({
  recorder,
  party,
  vectors,
  tie,
  label,
}: {
  readonly recorder: InspectorRecorder;
  readonly party: Party;
  readonly vectors: ReadonlyMap<PartyKey, StateVector>;
  readonly tie: Tie | undefined;
  readonly label: ClientLabel;
}) {
  // Rows that arrive after the panel opened get the fading tint; the ones already there do not.
  const [openedAt] = useState(() => recorder.total(party.key));
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const rows = recorder.rows(party.key);
  const relayVector = vectors.get('relay');
  const relayRevision = recorder.revision('relay');
  const relayDeletes = useMemo(
    () =>
      party.key === 'relay' ? undefined : Y.createDeleteSetFromStructStore(recorder.relayDoc.store),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the revision marks relay changes
    [party.key, recorder.relayDoc, relayRevision],
  );

  const entries = rows.map((row) => {
    const entry = toEntry(row, recorder, party, relayVector, relayDeletes, label);
    // An unchanged row keeps its entry object, so the memoized table row skips re-rendering.
    const cached = entryCache.get(row);
    if (cached && sameEntry(cached, entry)) return cached;
    entryCache.set(row, entry);
    return entry;
  });
  const decisive = tie ? decisiveRow(rows, tie.right) : undefined;

  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && stick.current) element.scrollTop = element.scrollHeight;
  });

  return (
    <div
      ref={scroller}
      className="lab-dock__scroll"
      onScroll={(event) => {
        const element = event.currentTarget;
        stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
      }}
    >
      {entries.length === 0 ? (
        <p className="lab-dock__empty">No operations recorded for {party.name} yet.</p>
      ) : (
        <OpLogTable
          entries={entries}
          decisive={decisive}
          freshAfter={openedAt}
          caption={`Operation log of ${party.name}`}
        />
      )}
    </div>
  );
}

/** The newest insert row that created the decisive item. */
function decisiveRow(rows: readonly OpRecord[], item: StoreItem): number | undefined {
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index] as OpRecord;
    if (
      row.kind === 'ins' &&
      row.client === item.client &&
      item.clock >= row.clock &&
      item.clock < row.clock + row.length
    ) {
      return row.seq;
    }
  }
  return undefined;
}

/** Last entry drawn for each op-log row; rows are replaced, never changed, when they grow. */
const entryCache = new WeakMap<OpRecord, OpLogEntry>();

const sameEntry = (a: OpLogEntry, b: OpLogEntry) =>
  a.state === b.state &&
  a.stateText === b.stateText &&
  a.letter === b.letter &&
  a.author === b.author &&
  a.slot === b.slot &&
  a.time === b.time;

function toEntry(
  row: OpRecord,
  recorder: InspectorRecorder,
  party: Party,
  relayVector: StateVector | undefined,
  relayDeletes: DeleteSet | undefined,
  label: ClientLabel,
): OpLogEntry {
  const actor = row.actor;
  const who = actor === undefined ? undefined : label(actor);
  const base = {
    seq: row.seq,
    time: elapsed(row.at, recorder.startedAt),
    slot: actor === undefined ? undefined : (recorder.slotOf(actor) ?? 'a'),
    letter: who && who.length === 1 ? who : '#',
    author: who && (who.length === 1 ? `Client ${who}` : `Client ${who} (left)`),
  };
  if (row.kind === 'net') {
    return { ...base, kind: 'net', id: row.note ?? '', state: 'local' };
  }
  let state: OpLogEntry['state'];
  let stateText: string | undefined;
  if (party.key === 'relay') {
    state = 'stored';
    stateText = row.from === 'seed' ? 'seed' : `from ${row.from ?? '?'}`;
  } else if (row.source === 'remote') {
    state = 'applied';
    stateText = row.from === 'seed' ? 'seed' : undefined;
  } else {
    const onRelay =
      row.kind === 'ins'
        ? (relayVector?.get(row.client) ?? 0) >= row.clock + row.length
        : relayDeletes !== undefined && deletedIn(relayDeletes, row.client, row.clock, row.length);
    state = onRelay ? 'acked' : 'queued';
  }
  const showsOrigins = row.kind === 'ins' && row.contentKind !== 'collected';
  return {
    ...base,
    kind: row.kind,
    id: rangeText(row.client, row.clock, row.length, label),
    content: row.content === null ? undefined : clip(row.content, CELL_CHARS),
    node: row.contentKind === 'node',
    origin: showsOrigins
      ? { left: idText(row.origin, label), right: idText(row.rightOrigin, label) }
      : undefined,
    state,
    stateText,
  };
}

/* Items ------------------------------------------------------------------------------------- */

/** `list item`, `heading`, `paragraph`: the block a text node belongs to. */
function blockName(block: ItemBlock): string {
  const name = block.path.includes('listItem') ? 'list item' : (block.path.at(-1) ?? 'text');
  return block.deleted ? `${name}, deleted` : name;
}

/** `“signed”` for text, the id range when the content is gone. */
const quoted = (item: StoreItem, label: ClientLabel) =>
  item.content === null
    ? rangeText(item.client, item.clock, item.length, label)
    : `“${item.content.trim() || item.content}”`;

function ItemsPanel({
  recorder,
  party,
  walk,
  tie,
  ties,
  relay,
  label,
}: {
  readonly recorder: InspectorRecorder;
  readonly party: Party;
  readonly walk: ItemWalk;
  readonly tie: Tie | undefined;
  readonly ties: number;
  readonly relay: StateVector | undefined;
  readonly label: ClientLabel;
}) {
  const items = walk.blocks.flatMap((block) => block.items);
  const tombstones = items.filter((item) => item.deleted).length;
  const variantOf = (item: StoreItem): ItemVariant => {
    if (tie && item === tie.right) return 'decisive';
    if (item.deleted) return 'tombstone';
    // Not on the relay yet: only this client has it so far.
    if (party.key !== 'relay' && (relay?.get(item.client) ?? 0) < item.clock + item.length) {
      return 'pending';
    }
    return 'default';
  };
  return (
    <div className="lab-dock__scroll lab-items">
      {tie ? (
        <DecisiveCard tie={tie} others={ties - 1} label={label} />
      ) : (
        <p className="lab-dock__empty">
          No two items compete for the same place in {party.name}’s copy yet. Cut a cable, type at
          the same spot on both sides, then plug it back in.
        </p>
      )}
      <h3 className="sc-h">
        Document order · {items.length} {items.length === 1 ? 'item' : 'items'}, {tombstones}{' '}
        {tombstones === 1 ? 'tombstone' : 'tombstones'}
      </h3>
      <ol className="lab-blocks">
        {walk.blocks.map((block) => (
          <li key={block.key} className="lab-block">
            <span className="lab-block__name">{blockName(block)}</span>
            <ul className="lab-block__items">
              {block.items.map((item) => (
                <li key={`${item.client}:${item.clock}`}>
                  <ItemChip
                    slot={recorder.slotOf(item.client) ?? 'a'}
                    text={item.content ?? `(${item.length})`}
                    id={rangeText(item.client, item.clock, item.length, label)}
                    origin={{
                      left: idText(item.origin, label),
                      right: idText(item.rightOrigin, label),
                    }}
                    variant={variantOf(item)}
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

function sameOrigin(id: StructId | null, label: ClientLabel, edge: string): string {
  const text = id ? idText(id, label) : edge;
  return `${text} = ${text}`;
}

/** States the rule that ordered the two items, from what the store shows. */
function DecisiveCard({
  tie,
  others,
  label,
}: {
  readonly tie: Tie;
  readonly others: number;
  readonly label: ClientLabel;
}) {
  const titleId = useId();
  const { left, right } = tie;
  const leftWho = label(left.client);
  const rightWho = label(right.client);
  const leftId = rangeText(left.client, left.clock, left.length, label);
  const rightId = rangeText(right.client, right.clock, right.length, label);
  const origin = tie.origin ? (
    <>
      left origin <code>{idText(tie.origin, label)}</code>
    </>
  ) : (
    'the start of the text as left origin'
  );
  const rightOrigin = tie.rightOrigin ? (
    <>
      right origin <code>{idText(tie.rightOrigin, label)}</code>
    </>
  ) : (
    'the end of the text as right origin'
  );
  return (
    <section className="sc-why lab-why" aria-labelledby={titleId} data-decisive={rightId}>
      <h3 className="sc-why__title" id={titleId}>
        <Icon name="inspect" />
        Why {quoted(left, label)} comes before {quoted(right, label)}
      </h3>
      <p>
        <code>{leftId}</code> {left.content !== null && <>“{visibleSpaces(left.content)}” </>}and{' '}
        <code>{rightId}</code> {right.content !== null && <>“{visibleSpaces(right.content)}” </>}
        were inserted concurrently with the same {origin} and the same {rightOrigin}. Neither origin
        separates them, so integration falls back to the client id.
      </p>
      <p className="sc-rule">
        <span>origin {sameOrigin(tie.origin, label, 'start')}</span>
        <span aria-hidden="true">·</span>
        <span>right {sameOrigin(tie.rightOrigin, label, 'end')}</span>
        <span aria-hidden="true">·</span>
        <b>
          {left.client} &lt; {right.client} → {leftWho} left of {rightWho}
        </b>
      </p>
      {others > 0 && (
        <p className="lab-why__more">
          {others} more {others === 1 ? 'pair' : 'pairs'} in this copy were ordered by the same
          rule.
        </p>
      )}
    </section>
  );
}

/* Clocks ------------------------------------------------------------------------------------ */

function clockCells(
  recorder: InspectorRecorder,
  vector: StateVector,
  union: StateVector,
): ClockEntry[] {
  const behind = deficits(vector, union);
  const label = recorder.label;
  const order = (client: number) => {
    const slot = recorder.slotOf(client);
    return label(client).length === 1 && slot ? slot.charCodeAt(0) : 1000 + (client % 1e6);
  };
  return [...union.keys()]
    .sort((a, b) => order(a) - order(b) || a - b)
    .map((client) => {
      const who = label(client);
      const present = who.length === 1;
      return {
        id: String(client),
        slot: recorder.slotOf(client) ?? 'a',
        letter: present ? who : '#',
        name: present ? who : `client ${client}`,
        outline: !present,
        clock: vector.get(client) ?? 0,
        behind: behind.get(client),
      };
    });
}

function gapText(gaps: readonly ClockGap[], label: ClientLabel): string {
  return gaps.map((gap) => rangeText(gap.client, gap.from, gap.to - gap.from, label)).join(', ');
}

function PartyName({ party }: { readonly party: Party }) {
  return (
    <span className="lab-party">
      {party.slot ? <ClientChip slot={party.slot} size="sm" /> : <Icon name="relay" size="sm" />}
      {party.name}
    </span>
  );
}

function ClocksPanel({
  recorder,
  parties,
  party,
  vectors,
}: {
  readonly recorder: InspectorRecorder;
  readonly parties: readonly Party[];
  readonly party: Party;
  readonly vectors: ReadonlyMap<PartyKey, StateVector>;
}) {
  const union = unionVector(vectors.values());
  const followed = vectors.get(party.key) ?? new Map<number, number>();
  const label = recorder.label;
  return (
    <div className="lab-dock__scroll">
      <table className="lab-table">
        <caption className="ml-visually-hidden">State vectors compared with {party.name}</caption>
        <thead>
          <tr>
            <th scope="col">Party</th>
            <th scope="col">State vector</th>
            <th scope="col">Compared with {party.name}</th>
          </tr>
        </thead>
        <tbody>
          {parties.map((each) => {
            const vector = vectors.get(each.key) ?? new Map<number, number>();
            const delta = vectorDelta(followed, vector);
            const same = delta.lacks.length === 0 && delta.extra.length === 0;
            return (
              <tr key={each.key} data-followed={each.key === party.key || undefined}>
                <th scope="row">
                  <PartyName party={each} />
                </th>
                <td>
                  <ClockVector
                    entries={clockCells(recorder, vector, union)}
                    label={`${each.name} state vector`}
                  />
                </td>
                <td className="lab-delta">
                  {each.key === party.key ? (
                    <span className="ml-faint">followed</span>
                  ) : same ? (
                    <span className="ml-faint">same state</span>
                  ) : (
                    <>
                      {delta.lacks.length > 0 && (
                        <span>
                          lacks{' '}
                          <code className="lab-delta__wait">{gapText(delta.lacks, label)}</code>
                        </span>
                      )}
                      {delta.extra.length > 0 && (
                        <span>
                          has <code>{gapText(delta.extra, label)}</code> that {party.name} lacks
                        </span>
                      )}
                    </>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/* Delete set -------------------------------------------------------------------------------- */

function DeletesPanel({
  recorder,
  party,
  revision,
  label,
}: {
  readonly recorder: InspectorRecorder;
  readonly party: Party;
  readonly revision: number;
  readonly label: ClientLabel;
}) {
  const rows = useMemo(() => {
    const list: { client: number; clock: number; len: number; text: string | null }[] = [];
    for (const [client, ranges] of deleteRanges(party.doc)) {
      for (const { clock, len } of ranges) {
        list.push({ client, clock, len, text: storedText(party.doc, client, clock, len) });
      }
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the revision marks doc changes
  }, [party.doc, revision]);
  const units = rows.reduce((sum, row) => sum + row.len, 0);
  return (
    <div className="lab-dock__scroll">
      <p className="lab-dock__note">
        {party.name} knows {rows.length} deleted {rows.length === 1 ? 'range' : 'ranges'} ({units}{' '}
        {units === 1 ? 'unit' : 'units'}). Deleted items stay in the list as tombstones so later
        inserts can still find their origins
        {party.key === 'relay'
          ? '; the relay collects their content and keeps only ids and lengths.'
          : '.'}
      </p>
      {rows.length > 0 && (
        <table className="lab-table">
          <caption className="ml-visually-hidden">Delete set of {party.name}</caption>
          <thead>
            <tr>
              <th scope="col">Author</th>
              <th scope="col">Range</th>
              <th scope="col">Units</th>
              <th scope="col">Content</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const who = label(row.client);
              return (
                <tr key={`${row.client}:${row.clock}`}>
                  <th scope="row">
                    <ClientChip
                      slot={recorder.slotOf(row.client) ?? 'a'}
                      letter={who.length === 1 ? who : '#'}
                      size="sm"
                      name={who.length === 1 ? `Client ${who}` : `Client ${who} (left)`}
                    />
                  </th>
                  <td className="lab-mono">{rangeText(row.client, row.clock, row.len, label)}</td>
                  <td className="lab-mono ml-faint">{row.len}</td>
                  <td className="lab-mono">
                    {row.text === null ? (
                      <span className="ml-faint">collected</span>
                    ) : (
                      <s>“{visibleSpaces(clip(row.text, CELL_CHARS))}”</s>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

/* Side column ------------------------------------------------------------------------------- */

function Aside({
  recorder,
  parties,
  follow,
  vectors,
}: {
  readonly recorder: InspectorRecorder;
  readonly parties: readonly Party[];
  readonly follow: PartyKey;
  readonly vectors: ReadonlyMap<PartyKey, StateVector>;
}) {
  const union = unionVector(vectors.values());
  const label = recorder.label;
  const revisions = parties.map((party) => recorder.revision(party.key)).join(',');
  const tombs = useMemo(
    () =>
      new Map(
        parties.map((party) => {
          const list: { client: number; clock: number; len: number; text: string | null }[] = [];
          for (const [client, ranges] of deleteRanges(party.doc)) {
            for (const { clock, len } of ranges) list.push({ client, clock, len, text: null });
          }
          // The newest few, with their text where the store still has it.
          const shown = list.slice(-ASIDE_TOMBS).map((tomb) => ({
            ...tomb,
            text: storedText(party.doc, tomb.client, tomb.clock, tomb.len),
          }));
          return [party.key, { shown, total: list.length }] as const;
        }),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- revisions mark doc changes
    [revisions],
  );
  return (
    <aside className="sc-dock__aside lab-dock__aside" aria-label="Clocks and delete sets">
      <h3 className="sc-h">Clocks</h3>
      {parties.map((party) => (
        <div key={party.key} className={cx('sc-kv', party.key === follow && 'lab-kv--followed')}>
          <span>{party.name}</span>
          <ClockVector
            entries={clockCells(recorder, vectors.get(party.key) ?? new Map(), union)}
            label={`${party.name} state vector`}
          />
        </div>
      ))}
      <h3 className="sc-h lab-dock__subhead">Delete set</h3>
      {parties.map((party) => {
        const entry = tombs.get(party.key);
        return (
          <div key={party.key} className={cx('sc-kv', party.key === follow && 'lab-kv--followed')}>
            <span>{party.name}</span>
            <span className="lab-tombs">
              {!entry || entry.total === 0 ? (
                <span className="ml-faint">none</span>
              ) : (
                <>
                  {entry.shown.map((tomb) => (
                    <Tomb
                      key={`${tomb.client}:${tomb.clock}`}
                      slot={recorder.slotOf(tomb.client) ?? 'a'}
                      text={tomb.text}
                      id={rangeText(tomb.client, tomb.clock, tomb.len, label)}
                    />
                  ))}
                  {entry.total > entry.shown.length && (
                    <span className="ml-faint">+{entry.total - entry.shown.length}</span>
                  )}
                </>
              )}
            </span>
          </div>
        );
      })}
    </aside>
  );
}

/** One-line tombstone: struck content (or `collected`) and its id range. */
function Tomb({
  slot,
  text,
  id,
}: {
  readonly slot: Slot;
  readonly text: string | null;
  readonly id: string;
}): ReactNode {
  return (
    <span className={cx('lab-tomb', `ml-c-${slot}`)}>
      <span className="ml-visually-hidden">Deleted </span>
      {text === null ? (
        <span className="lab-tomb__gone">collected</span>
      ) : (
        <s className="lab-tomb__text">{visibleSpaces(clip(text, 12))}</s>
      )}
      <span className="lab-tomb__id">{id}</span>
    </span>
  );
}
