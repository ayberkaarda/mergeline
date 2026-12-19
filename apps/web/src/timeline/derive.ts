import * as Y from 'yjs';
import type { Slot } from '../lab/scenarios';
import type { History, RecordedUpdate } from './history';

/** Keystrokes further apart than this start a new operation. */
export const OP_GAP_MS = 800;

export type TimelineOpKind = 'ins' | 'del' | 'edit';

/**
 * One step of the timeline: a run of updates one client made in a row (typing a word, erasing
 * one), or a single update. Steps are ordered by when they started.
 */
export interface TimelineOp {
  /** Position in {@link Timeline.ops}, counting from 0. */
  readonly index: number;
  readonly slot: Slot;
  readonly client: number;
  readonly kind: TimelineOpKind;
  /** Start and end, in milliseconds since the recording started. */
  readonly at: number;
  readonly end: number;
  /** The recorded updates it is made of, in order. */
  readonly updates: readonly Uint8Array[];
  /** Made while the client's cable was cut. */
  readonly offline: boolean;
  /** When the relay had all of it; missing if it never got there. */
  readonly reachedAt: number | undefined;
}

/** A stretch of time a client spent with its cable cut. */
export interface OfflineSpan {
  readonly slot: Slot;
  readonly from: number;
  readonly to: number;
  /** The cable was still cut when the recording ended. */
  readonly open: boolean;
}

/** The moment edits made offline reached the relay, and so everyone else. */
export interface SyncEvent {
  readonly at: number;
  readonly slots: readonly Slot[];
  /** Operations it delivered. */
  readonly ops: number;
}

export interface Timeline {
  readonly history: History;
  readonly ops: readonly TimelineOp[];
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
  /** Deleted units, for joining backspaces: client and clock range. */
  readonly deletes: readonly { client: number; clock: number; len: number }[];
  /** Units it builds on: origins and parents of its items, and the units it deletes. */
  readonly needs: readonly { client: number; clock: number }[];
}

function shapeOf(update: Uint8Array, client: number): Shape {
  const { structs, ds } = Y.decodeUpdate(update);
  let first = -1;
  let last = -1;
  let origin: Y.ID | null = null;
  const needs: { client: number; clock: number }[] = [];
  for (const struct of structs) {
    if (!(struct instanceof Y.Item) || struct.id.client !== client) continue;
    if (struct.origin) needs.push(struct.origin);
    if (struct.rightOrigin) needs.push(struct.rightOrigin);
    if (struct.parent instanceof Y.ID) needs.push(struct.parent);
    if (first < 0 || struct.id.clock < first) {
      first = struct.id.clock;
      origin = struct.origin;
    }
    last = Math.max(last, struct.id.clock + struct.length - 1);
  }
  const deletes: { client: number; clock: number; len: number }[] = [];
  for (const [owner, ranges] of ds.clients) {
    for (const { clock, len } of ranges) {
      deletes.push({ client: owner, clock, len });
      for (let unit = clock; unit < clock + len; unit++) needs.push({ client: owner, clock: unit });
    }
  }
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

/** Cable spans per client, from the recorded plug and cut events. */
export function offlineSpans(history: History): OfflineSpan[] {
  const spans: OfflineSpan[] = [];
  const cutAt = new Map<Slot, number>();
  for (const event of [...history.cables].sort((a, b) => a.at - b.at)) {
    if (!event.online) {
      if (!cutAt.has(event.slot)) cutAt.set(event.slot, event.at);
    } else {
      const from = cutAt.get(event.slot);
      if (from === undefined) continue;
      cutAt.delete(event.slot);
      spans.push({ slot: event.slot, from, to: event.at, open: false });
    }
  }
  for (const [slot, from] of cutAt) {
    spans.push({ slot, from, to: history.duration, open: true });
  }
  return spans.sort((a, b) => a.from - b.from || a.slot.localeCompare(b.slot));
}

const isOffline = (spans: readonly OfflineSpan[], slot: Slot, at: number) =>
  spans.some((span) => span.slot === slot && at >= span.from && (at < span.to || span.open));

/** When each unit was made: the starting content at `-Infinity`, recorded units at their time. */
function creationTimes(history: History): (client: number, clock: number) => number {
  const base = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(history.base));
  const ranges = new Map<number, { from: number; to: number; at: number }[]>();
  for (const update of history.updates) {
    for (const struct of Y.decodeUpdate(update.update).structs) {
      if (struct.id.client !== update.client) continue;
      let list = ranges.get(update.client);
      if (!list) {
        list = [];
        ranges.set(update.client, list);
      }
      list.push({ from: struct.id.clock, to: struct.id.clock + struct.length, at: update.at });
    }
  }
  for (const list of ranges.values()) list.sort((a, b) => a.from - b.from);
  return (client, clock) => {
    if (clock < (base.get(client) ?? 0)) return -Infinity;
    const list = ranges.get(client);
    if (!list) return Infinity;
    let low = 0;
    let high = list.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const range = list[middle] as { from: number; to: number; at: number };
      if (clock < range.from) high = middle - 1;
      else if (clock >= range.to) low = middle + 1;
      else return range.at;
    }
    return Infinity;
  };
}

/**
 * Joins the recorded updates into operations. Updates of one client join while they continue
 * the same run (typing on, erasing on) without a pause or a cable change, and only while
 * everything they build on is the run's own or older than the run: an update that builds on text
 * which arrived during the run starts a new operation. Operations are ordered by start, so every
 * operation comes after all the operations it depends on.
 */
export function groupOps(history: History, spans = offlineSpans(history)): TimelineOp[] {
  const createdAt = creationTimes(history);
  interface Open {
    slot: Slot;
    client: number;
    shape: Shape;
    at: number;
    end: number;
    updates: Uint8Array[];
    offline: boolean;
    reachedAt: number | undefined;
    reached: boolean;
    /** First own clock of the run; later own units belong to it. */
    firstClock: number;
  }
  const done: Open[] = [];
  const open = new Map<number, Open>();
  // Cable changes break runs: walk all events in time order.
  type Event =
    | { at: number; order: number; type: 'update'; update: RecordedUpdate }
    | { at: number; order: number; type: 'break'; slot: Slot };
  const events: Event[] = [
    ...history.updates.map((update, order): Event => ({
      at: update.at,
      order,
      type: 'update',
      update,
    })),
    ...history.cables.map((cable, order): Event => ({
      at: cable.at,
      order,
      type: 'break',
      slot: cable.slot,
    })),
  ];
  // Stable on time; at the same millisecond a break comes before an update, so an update made
  // right after a cable change does not join the run before it.
  events.sort(
    (a, b) => a.at - b.at || (a.type === b.type ? a.order - b.order : a.type === 'break' ? -1 : 1),
  );

  const close = (client: number) => {
    const run = open.get(client);
    if (run) done.push(run);
    open.delete(client);
  };

  for (const event of events) {
    if (event.type === 'break') {
      for (const [client, run] of open) if (run.slot === event.slot) close(client);
      continue;
    }
    const { update } = event;
    const shape = shapeOf(update.update, update.client);
    const offline = isOffline(spans, update.slot, update.at);
    const run = open.get(update.client);
    if (
      run &&
      run.offline === offline &&
      update.at - run.end <= OP_GAP_MS &&
      continues(run.shape, shape, update.client) &&
      shape.needs.every(
        (unit) =>
          (unit.client === run.client && unit.clock >= run.firstClock) ||
          createdAt(unit.client, unit.clock) < run.at,
      )
    ) {
      run.updates.push(update.update);
      run.end = update.at;
      run.shape = {
        ...shape,
        first: run.shape.first,
        origin: run.shape.origin,
        deletes: shape.deletes,
      };
      if (update.reachedAt === undefined) run.reached = false;
      else run.reachedAt = Math.max(run.reachedAt ?? 0, update.reachedAt);
      continue;
    }
    close(update.client);
    open.set(update.client, {
      slot: update.slot,
      client: update.client,
      shape,
      at: update.at,
      end: update.at,
      updates: [update.update],
      offline,
      reachedAt: update.reachedAt,
      reached: update.reachedAt !== undefined,
      firstClock: shape.first >= 0 ? shape.first : Infinity,
    });
  }
  for (const client of [...open.keys()]) close(client);

  return done
    .sort((a, b) => a.at - b.at || a.client - b.client)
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
    .map((op) => ({ at: op.reachedAt as number, slot: op.slot }))
    .sort((a, b) => a.at - b.at);
  const syncs: { at: number; slots: Set<Slot>; ops: number; last: number }[] = [];
  for (const delivery of deliveries) {
    const current = syncs.at(-1);
    if (current && delivery.at - current.last <= windowMs) {
      current.slots.add(delivery.slot);
      current.ops++;
      current.last = delivery.at;
    } else {
      syncs.push({ at: delivery.at, slots: new Set([delivery.slot]), ops: 1, last: delivery.at });
    }
  }
  // The line marks when the whole backlog was in.
  return syncs.map((sync) => ({ at: sync.last, slots: [...sync.slots].sort(), ops: sync.ops }));
}

/** The operations, offline spans and syncs of a recording. */
export function buildTimeline(history: History): Timeline {
  const recorded = offlineSpans(history);
  const ops = groupOps(history, recorded);
  const syncs = syncEvents(ops);
  // The run ends with its last event, not when it was handed over: the lab may sit idle first.
  const lastEvent = Math.max(
    0,
    ...ops.map((op) => Math.max(op.end, op.reachedAt ?? 0)),
    ...syncs.map((sync) => sync.at),
    ...history.cables.map((cable) => cable.at),
  );
  const duration = Math.min(
    Math.max(history.duration, 1),
    Math.max(lastEvent + Math.max(400, lastEvent * 0.04), 1),
  );
  const spans = recorded.map((span) => (span.open ? { ...span, to: duration } : span));
  return { history, ops, spans, syncs, duration };
}

/** Operations that started at or before `time`: the playhead position for that time. */
export function positionAt(ops: readonly TimelineOp[], time: number): number {
  let low = 0;
  let high = ops.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((ops[middle] as TimelineOp).at <= time) low = middle + 1;
    else high = middle;
  }
  return low;
}
