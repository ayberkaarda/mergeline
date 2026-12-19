import * as Y from 'yjs';
import type { Slot } from '../lab/scenarios';
import type { History } from './history';
import { deleteSetRanges, type UnitRange } from './ranges';

/** Keystrokes further apart than this start a new operation. */
export const OP_GAP_MS = 800;

export type TimelineOpKind = 'ins' | 'del' | 'edit';

/**
 * One step of the timeline for navigation and the side card: a run of updates one client made
 * in a row (typing a word, erasing one), or a single update. The replay itself applies the
 * recorded updates one by one, in the order they were made; an operation only names a stretch
 * of them. Operations are ordered by their first update.
 */
export interface TimelineOp {
  /** Position in {@link Timeline.ops}, counting from 0. */
  readonly index: number;
  readonly slot: Slot;
  readonly client: number;
  readonly kind: TimelineOpKind;
  /** Times of its first and last update, in milliseconds since the recording started. */
  readonly at: number;
  readonly end: number;
  /** Indexes of its updates in {@link History.updates}, in order. */
  readonly updates: readonly number[];
  /** Made while the client's cable was cut. */
  readonly offline: boolean;
  /** When the relay had all of it; missing if it never got there. */
  readonly reachedAt: number | undefined;
}

/** A stretch of time a client spent with its cable cut. */
export interface OfflineSpan {
  readonly client: number;
  readonly slot: Slot;
  readonly from: number;
  readonly to: number;
  /** How it ended: the cable was plugged back in, the client left, or the recording ended. */
  readonly until: 'plugged' | 'left' | 'end';
}

/** The moment edits made offline reached the relay. */
export interface SyncEvent {
  readonly at: number;
  readonly clients: readonly number[];
  /** Operations whose offline edits it completed. */
  readonly ops: number;
}

export interface Timeline {
  readonly history: History;
  readonly ops: readonly TimelineOp[];
  /** For every recorded update, the index of its operation. */
  readonly opOf: Int32Array;
  /**
   * Positions (updates applied) where an operation is complete, ascending: the stops of
   * stepping by operation.
   */
  readonly stops: readonly number[];
  readonly spans: readonly OfflineSpan[];
  readonly syncs: readonly SyncEvent[];
  readonly duration: number;
}

interface Shape {
  readonly kind: TimelineOpKind;
  /** First and last inserted unit of the client's own, and the left origin of the first. */
  readonly first: number;
  readonly last: number;
  readonly origin: Y.ID | null;
  /** Deleted ranges, for joining backspaces. */
  readonly deletes: readonly UnitRange[];
  /** Ranges of units it builds on: origins and parents of its items, and the units it deletes. */
  readonly needs: readonly UnitRange[];
}

function shapeOf(update: Uint8Array, client: number): Shape {
  const { structs, ds } = Y.decodeUpdate(update);
  let first = -1;
  let last = -1;
  let origin: Y.ID | null = null;
  const needs: UnitRange[] = [];
  const unit = (id: Y.ID) => needs.push({ client: id.client, clock: id.clock, len: 1 });
  for (const struct of structs) {
    if (!(struct instanceof Y.Item) || struct.id.client !== client) continue;
    if (struct.origin) unit(struct.origin);
    if (struct.rightOrigin) unit(struct.rightOrigin);
    if (struct.parent instanceof Y.ID) unit(struct.parent);
    if (first < 0 || struct.id.clock < first) {
      first = struct.id.clock;
      origin = struct.origin;
    }
    last = Math.max(last, struct.id.clock + struct.length - 1);
  }
  const deletes = deleteSetRanges(ds);
  needs.push(...deletes);
  const inserts = first >= 0;
  const kind: TimelineOpKind =
    inserts && deletes.length > 0 ? 'edit' : inserts ? 'ins' : deletes.length > 0 ? 'del' : 'edit';
  return { kind, first, last, origin, deletes, needs };
}

/** Whether `next` carries on typing (or erasing) where `previous` stopped. */
function continues(previous: Shape, next: Shape, client: number): boolean {
  if (previous.kind !== next.kind) return false;
  if (next.kind === 'ins') {
    return (
      next.first >= 0 &&
      next.first === previous.last + 1 &&
      next.origin !== null &&
      next.origin.client === client &&
      next.origin.clock === previous.last
    );
  }
  if (next.kind === 'del') {
    const [a] = previous.deletes;
    const [b] = next.deletes;
    if (!a || !b || previous.deletes.length !== 1 || next.deletes.length !== 1) return false;
    // Backspace erases the unit before, forward delete the one after.
    return a.client === b.client && (b.clock + b.len === a.clock || b.clock === a.clock + a.len);
  }
  return false;
}

/** Cable events and departures in recording order. */
function cableOrder(history: History) {
  return [...history.cables]
    .map((cable, order) => ({ cable, order }))
    .sort(
      (a, b) => a.cable.position - b.cable.position || a.cable.at - b.cable.at || a.order - b.order,
    )
    .map(({ cable }) => cable);
}

/**
 * Offline spans per client: a cut opens one, the next plug of the same client closes it, and so
 * does the client leaving the lab. A span still open at the end reaches the end of the recording.
 */
export function offlineSpans(history: History): OfflineSpan[] {
  const spans: OfflineSpan[] = [];
  const cutAt = new Map<number, number>();
  const slotOf = new Map(history.clients.map((client) => [client.clientId, client.slot]));
  for (const event of cableOrder(history)) {
    if (!event.online) {
      if (!cutAt.has(event.client)) cutAt.set(event.client, event.at);
    } else {
      const from = cutAt.get(event.client);
      if (from === undefined) continue;
      cutAt.delete(event.client);
      spans.push({ client: event.client, slot: event.slot, from, to: event.at, until: 'plugged' });
    }
  }
  for (const [client, from] of cutAt) {
    const leftAt = history.clients.find((entry) => entry.clientId === client)?.leftAt;
    const slot = slotOf.get(client) ?? 'a';
    spans.push(
      leftAt === undefined
        ? { client, slot, from, to: history.duration, until: 'end' }
        : { client, slot, from, to: Math.max(from, leftAt), until: 'left' },
    );
  }
  return spans.sort((a, b) => a.from - b.from || a.client - b.client);
}

/**
 * When the units of a client were made. Units of the starting content count as made before
 * everything (`-Infinity`); units nobody recorded, as never (`Infinity`). A client's clocks grow
 * with time, so the latest unit of a range is its last one; a gap anywhere in the range makes the
 * whole range unknown.
 */
function creationIndex(history: History): (client: number, from: number, to: number) => number {
  const base = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(history.base));
  interface Made {
    readonly from: number;
    readonly to: number;
    readonly at: number;
    /** Start of the stretch of recorded units, without gaps, that this one ends. */
    readonly block: number;
  }
  const made = new Map<number, { from: number; to: number; at: number }[]>();
  for (const update of history.updates) {
    for (const struct of Y.decodeUpdate(update.update).structs) {
      if (struct.id.client !== update.client) continue;
      let list = made.get(update.client);
      if (!list) {
        list = [];
        made.set(update.client, list);
      }
      list.push({ from: struct.id.clock, to: struct.id.clock + struct.length, at: update.at });
    }
  }
  const index = new Map<number, Made[]>();
  for (const [client, list] of made) {
    list.sort((a, b) => a.from - b.from);
    const baseEnd = base.get(client) ?? 0;
    const blocks: Made[] = [];
    for (const range of list) {
      const previous = blocks.at(-1);
      const block =
        previous && previous.to >= range.from
          ? previous.block
          : range.from <= baseEnd
            ? -Infinity
            : range.from;
      blocks.push({ ...range, block });
    }
    index.set(client, blocks);
  }
  return (client, from, to) => {
    const start = Math.max(from, base.get(client) ?? 0);
    if (start >= to) return -Infinity;
    const list = index.get(client);
    if (!list) return Infinity;
    let low = 0;
    let high = list.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const range = list[middle] as Made;
      if (to - 1 < range.from) high = middle - 1;
      else if (to - 1 >= range.to) low = middle + 1;
      else return range.block <= start ? range.at : Infinity;
    }
    return Infinity;
  };
}

/**
 * Joins the recorded updates into operations. Updates of one client join while they continue
 * the same run (typing on, erasing on) without a pause or a cable change, and only while
 * everything they build on is the run's own or older than the run: an update that builds on text
 * which arrived during the run starts a new operation.
 */
export function groupOps(history: History): TimelineOp[] {
  const createdBetween = creationIndex(history);
  interface Open {
    slot: Slot;
    client: number;
    shape: Shape;
    at: number;
    end: number;
    updates: number[];
    offline: boolean;
    reachedAt: number | undefined;
    reached: boolean;
    /** First own clock of the run; later own units belong to it. */
    firstClock: number;
  }
  const done: Open[] = [];
  const open = new Map<number, Open>();
  const offline = new Set<number>();
  const cables = cableOrder(history);
  let nextCable = 0;

  const close = (client: number) => {
    const run = open.get(client);
    if (run) done.push(run);
    open.delete(client);
  };

  history.updates.forEach((update, index) => {
    // A cable change breaks the client's run; it sits between the updates it was recorded among.
    for (; nextCable < cables.length; nextCable++) {
      const cable = cables[nextCable];
      if (!cable || cable.position > index) break;
      if (cable.online) offline.delete(cable.client);
      else offline.add(cable.client);
      close(cable.client);
    }
    const shape = shapeOf(update.update, update.client);
    const cut = offline.has(update.client);
    const run = open.get(update.client);
    if (
      run &&
      run.offline === cut &&
      update.at - run.end <= OP_GAP_MS &&
      continues(run.shape, shape, update.client) &&
      shape.needs.every(({ client, clock, len }) => {
        const to = client === run.client ? Math.min(clock + len, run.firstClock) : clock + len;
        return clock >= to || createdBetween(client, clock, to) < run.at;
      })
    ) {
      run.updates.push(index);
      run.end = update.at;
      run.shape = { ...shape, first: run.shape.first, origin: run.shape.origin };
      if (update.reachedAt === undefined) run.reached = false;
      else run.reachedAt = Math.max(run.reachedAt ?? 0, update.reachedAt);
      return;
    }
    close(update.client);
    open.set(update.client, {
      slot: update.slot,
      client: update.client,
      shape,
      at: update.at,
      end: update.at,
      updates: [index],
      offline: cut,
      reachedAt: update.reachedAt,
      reached: update.reachedAt !== undefined,
      firstClock: shape.first >= 0 ? shape.first : Infinity,
    });
  });
  for (const client of [...open.keys()]) close(client);

  return done
    .sort((a, b) => (a.updates[0] ?? 0) - (b.updates[0] ?? 0))
    .map((run, index) => ({
      index,
      slot: run.slot,
      client: run.client,
      kind: run.shape.kind,
      at: run.at,
      end: run.end,
      updates: run.updates,
      offline: run.offline,
      reachedAt: run.reached ? run.reachedAt : undefined,
    }));
}

/**
 * Moments edits made offline reached the relay. Operations delivered within a short window of
 * each other count as one sync (a reconnect delivers its backlog in a few frames).
 */
export function syncEvents(ops: readonly TimelineOp[], windowMs = 400): SyncEvent[] {
  const deliveries = ops
    .filter((op) => op.offline && op.reachedAt !== undefined)
    .map((op) => ({ at: op.reachedAt as number, client: op.client }))
    .sort((a, b) => a.at - b.at);
  const syncs: { clients: Set<number>; ops: number; last: number }[] = [];
  for (const delivery of deliveries) {
    const current = syncs.at(-1);
    if (current && delivery.at - current.last <= windowMs) {
      current.clients.add(delivery.client);
      current.ops++;
      current.last = delivery.at;
    } else {
      syncs.push({ clients: new Set([delivery.client]), ops: 1, last: delivery.at });
    }
  }
  // The line marks when the whole backlog was in.
  return syncs.map((sync) => ({
    at: sync.last,
    clients: [...sync.clients].sort((a, b) => a - b),
    ops: sync.ops,
  }));
}

/** The operations, offline spans and syncs of a recording. */
export function buildTimeline(history: History): Timeline {
  const recorded = offlineSpans(history);
  const ops = groupOps(history);
  const opOf = new Int32Array(history.updates.length);
  const ends: number[] = [];
  for (const op of ops) {
    for (const update of op.updates) opOf[update] = op.index;
    ends.push((op.updates.at(-1) ?? 0) + 1);
  }
  const stops = [...new Set(ends)].sort((a, b) => a - b);
  const syncs = syncEvents(ops);
  // The run ends with its last event, not when it was handed over: the lab may sit idle first.
  let lastEvent = 0;
  for (const op of ops) lastEvent = Math.max(lastEvent, op.end, op.reachedAt ?? 0);
  for (const sync of syncs) lastEvent = Math.max(lastEvent, sync.at);
  for (const cable of history.cables) lastEvent = Math.max(lastEvent, cable.at);
  for (const client of history.clients) lastEvent = Math.max(lastEvent, client.leftAt ?? 0);
  const duration = Math.min(
    Math.max(history.duration, 1),
    Math.max(lastEvent + Math.max(400, lastEvent * 0.04), 1),
  );
  const spans = recorded.map((span) =>
    span.until === 'end' ? { ...span, to: duration } : { ...span, to: Math.min(span.to, duration) },
  );
  return { history, ops, opOf, stops, spans, syncs, duration };
}

/**
 * Updates made at or before `time`: the playhead position for that time. Updates are in the
 * order they were made and their times never go back, so they are a prefix.
 */
export function positionAt(history: History, time: number): number {
  const { updates } = history;
  let low = 0;
  let high = updates.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((updates[middle] as History['updates'][number]).at <= time) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Time of a position: when its last update was made (0 before any). */
export function timeOf(history: History, position: number): number {
  return position <= 0 ? 0 : (history.updates[position - 1]?.at ?? 0);
}

/** Index of the operation the last applied update belongs to, or `undefined` at position 0. */
export function opAt(timeline: Timeline, position: number): number | undefined {
  return position > 0 ? timeline.opOf[position - 1] : undefined;
}
