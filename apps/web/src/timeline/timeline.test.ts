import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { CONTENT_FIELD } from '@mergeline/editor';
import { locate, writeBlocks } from '../lab/content';
import { canonicalState } from '../lab/convergence';
import { prng } from '../lab/random';
import { scenarioById } from '../lab/scenarios';
import { LabSession } from '../lab/session';
import {
  buildTimeline,
  groupOps,
  OP_GAP_MS,
  offlineSpans,
  opAt,
  positionAt,
  syncEvents,
  timeOf,
  type TimelineOp,
} from './derive';
import { describeOp } from './format';
import { type History, HistoryRecorder } from './history';
import { indexRanges, splitByIndex, subtractRanges } from './ranges';
import { replayTree, treeText, type ReplayNode, type Segment } from './render';
import { CHECKPOINT_BYTES, hasPending, Replayer, ReplayError } from './replay';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const TICK_MS = 10;
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function drive<T>(promise: Promise<T>, budgetMs = 60_000): Promise<T> {
  let settled = false;
  const tracked = promise.finally(() => {
    settled = true;
  });
  tracked.catch(() => undefined);
  for (let elapsed = 0; !settled; elapsed += TICK_MS) {
    if (elapsed > budgetMs) throw new Error('the run did not end');
    await advance(TICK_MS);
  }
  return tracked;
}

async function waitFor(condition: () => boolean, budgetMs = 30_000) {
  for (let elapsed = 0; !condition(); elapsed += TICK_MS) {
    if (elapsed > budgetMs) throw new Error('condition not met');
    await advance(TICK_MS);
  }
}

function lab(seed = 1) {
  const session = new LabSession({ random: prng(seed), notifyDelayMs: 0 });
  session.start();
  onTestFinished(() => session.destroy());
  return session;
}

const converged = (session: LabSession) => () =>
  session.getSnapshot().verdict.state === 'converged' &&
  session.getSnapshot().replicas.every((replica) => replica.status === 'synced');

/**
 * Watches documents apart from the recorder: every update any of them emits, made there or
 * received, goes into one union document as it happens. Entry `k` is the union's state, captured
 * the moment the recorder held `k` updates, with the wall-clock time; nothing of it comes from
 * the recording.
 */
function witness(recorder: HistoryRecorder, docs: readonly Y.Doc[]) {
  expect(recorder.size).toBe(0);
  const union = new Y.Doc({ gc: false });
  for (const doc of docs) Y.applyUpdate(union, Y.encodeStateAsUpdate(doc));
  const states = [{ wall: Date.now(), state: canonicalState(union), pending: false }];
  const stops = docs.map((doc) => {
    // Registered after the recorder's own listener, so the recorder has counted the update.
    const onUpdate = (update: Uint8Array) => {
      Y.applyUpdate(union, update);
      while (states.length <= recorder.size) {
        states.push({ wall: Date.now(), state: canonicalState(union), pending: hasPending(union) });
      }
    };
    doc.on('update', onUpdate);
    return () => doc.off('update', onUpdate);
  });
  onTestFinished(() => {
    for (const stop of stops) stop();
  });
  return states;
}

/** Every position, forward, backward and in a random order. */
function everyPosition(length: number, seed = 3): number[] {
  const order = Array.from({ length: length + 1 }, (_, index) => index);
  const random = prng(seed);
  const shuffled = [...order].sort(() => random() - 0.5);
  return [...order, ...[...order].reverse(), ...shuffled];
}

/** Checks every position of a replay against the witnessed states. */
function expectReplayMatches(
  history: History,
  states: ReturnType<typeof witness>,
  options: { checkpointEvery: number; checkpointBytes: number },
) {
  expect(states).toHaveLength(history.updates.length + 1);
  expect(states.some((entry) => entry.pending)).toBe(false);
  // The recorded times are the times the witness saw each update made.
  history.updates.forEach((update, index) => {
    expect(update.at).toBe((states[index + 1]?.wall ?? 0) - history.startedAt);
  });
  const replayer = new Replayer(buildTimeline(history), options);
  for (const position of everyPosition(replayer.length)) {
    const doc = replayer.docAt(position);
    expect(hasPending(doc)).toBe(false);
    expect(canonicalState(doc)).toBe(states[position]?.state);
  }
  expect(replayer.cachedBytes).toBeLessThanOrEqual(options.checkpointBytes);
  return replayer;
}

/** Every text segment of a tree. */
function segments(nodes: readonly ReplayNode[]): Segment[] {
  const all: Segment[] = [];
  for (const node of nodes) {
    if (node.type === 'text') all.push(...node.segments);
    else if (node.type === 'block') all.push(...segments(node.children));
  }
  return all;
}

const textBy = (nodes: readonly ReplayNode[], client: number) =>
  segments(nodes)
    .filter((segment) => !segment.seed && !segment.deleted && segment.client === client)
    .map((segment) => segment.text)
    .join('');

const visibleAt = (replayer: Replayer, position: number) =>
  treeText(
    replayTree(replayer.docAt(position), { replayer, position, showDeleted: false }),
  ).replace(/\n/g, ' ');

describe('HistoryRecorder in the lab', () => {
  it('records every client update with its time, the cable cut and delivery to the relay', async () => {
    const session = lab();
    await waitFor(converged(session));
    await drive(session.play(scenarioById('same-sentence')));
    await waitFor(converged(session));
    const history = session.history.capture();
    const [a, b] = session.replicas;
    expect(a && b).toBeTruthy();
    expect(history.title).toBe('Same sentence, one client offline');
    expect(history.clients.map((client) => client.letter)).toEqual(['A', 'B']);
    // 'signed ' by A, 'tested ' and 'by ' by B, one update per keystroke, and B's three erasures.
    const perClient = (client: number) =>
      history.updates.filter((update) => update.client === client).length;
    expect(perClient(a?.clientId ?? 0)).toBe('signed '.length);
    expect(perClient(b?.clientId ?? 0)).toBe('tested '.length + 'on '.length + 'by '.length);
    // Times only go forward and every update reached the relay once the run converged.
    const times = history.updates.map((update) => update.at);
    expect(times).toEqual([...times].sort((x, y) => x - y));
    expect(history.updates.every((update) => update.reachedAt !== undefined)).toBe(true);
    expect(history.cables.map((cable) => [cable.client, cable.online])).toEqual([
      [a?.clientId, false],
      [a?.clientId, true],
    ]);
    // Updates made while cut off reached the relay only after the cable was plugged back in.
    const plugged = history.cables[1]?.at ?? 0;
    for (const update of history.updates.filter((u) => u.slot === 'a')) {
      expect(update.reachedAt).toBeGreaterThanOrEqual(plugged);
    }
  });

  it.each(['same-sentence', 'delete-edit', 'standup', 'slow-link'])(
    'replays every position of "%s" to the state witnessed live, without pending structs',
    async (id) => {
      const session = lab();
      await waitFor(converged(session));
      // Playing loads the scenario's clients at once; every script waits before its first edit.
      const playing = session.play(scenarioById(id));
      const states = witness(
        session.history,
        session.replicas.map((replica) => replica.doc),
      );
      await drive(playing);
      // Client C of the standup drops 30 % of its frames: give it time.
      await waitFor(converged(session), 120_000);
      const history = session.history.capture();
      // Small checkpoints in a small budget: most positions come from a rebuilt checkpoint.
      const replayer = expectReplayMatches(history, states, {
        checkpointEvery: 4,
        checkpointBytes: 4096,
      });
      // The end is what every client converged to.
      for (const replica of session.replicas) {
        expect(canonicalState(replayer.docAt(replayer.length))).toBe(canonicalState(replica.doc));
      }
    },
  );

  it('replays a fuzzed run with lossy links, cuts and three clients as it happened', async () => {
    const session = lab(5);
    session.setClientCount(3);
    for (const replica of session.replicas) {
      session.setNetwork(replica.slot, { latencyMs: 30, jitterMs: 20, dropPercent: 10 });
    }
    await waitFor(converged(session));
    const states = witness(
      session.history,
      session.replicas.map((replica) => replica.doc),
    );
    await drive(session.fuzz(80, 5));
    await waitFor(converged(session));
    const history = session.history.capture();
    expect(history.cables.length).toBeGreaterThan(0);
    expectReplayMatches(history, states, { checkpointEvery: 8, checkpointBytes: 16_384 });
  });

  it('attributes text to the client that inserted it and deletions to who deleted', async () => {
    const session = lab();
    await waitFor(converged(session));
    await drive(session.play(scenarioById('same-sentence')));
    await waitFor(converged(session));
    const [a, b] = session.replicas;
    const replayer = new Replayer(buildTimeline(session.history.capture()));
    const position = replayer.length;
    const doc = replayer.docAt(position);
    const tree = replayTree(doc, { replayer, position, showDeleted: true });
    expect(textBy(tree, a?.clientId ?? 0)).toBe('signed ');
    expect(textBy(tree, b?.clientId ?? 0)).toBe('tested by ');
    const ghost = segments(tree).filter((segment) => segment.deleted);
    expect(ghost.map((segment) => segment.text).join('')).toBe('on ');
    expect(
      ghost.every(
        (segment) => segment.deletedBy === b?.clientId && segment.seed && !segment.cascade,
      ),
    ).toBe(true);
    // Hidden deleted text leaves the visible text the clients show.
    expect(visibleAt(replayer, position)).toContain('Ship the signed tested release by Friday.');
  });

  it('shows a run of typing keystroke by keystroke, not all at its first one', async () => {
    const session = lab();
    await waitFor(converged(session));
    await drive(session.play(scenarioById('same-sentence')));
    await waitFor(converged(session));
    const history = session.history.capture();
    const timeline = buildTimeline(history);
    const replayer = new Replayer(timeline);
    const signed = timeline.ops.find((op) => op.slot === 'a' && op.kind === 'ins');
    expect(signed?.updates).toHaveLength('signed '.length);
    const third = history.updates[signed?.updates[2] ?? -1];
    // At the time of A's third keystroke, "sig" is there and the rest of the word is not.
    const position = positionAt(history, third?.at ?? 0);
    const text = visibleAt(replayer, position);
    expect(text).toContain('sig');
    expect(text).not.toContain('signed');
    // The side card names the run, three of its seven updates in.
    expect(opAt(timeline, signed ? (signed.updates[2] ?? 0) + 1 : 0)).toBe(signed?.index);
    // Stepping by operation stops where an operation is complete.
    const end = (signed?.updates.at(-1) ?? 0) + 1;
    expect(timeline.stops).toContain(end);
    expect(visibleAt(replayer, end)).toContain('signed ');
  });

  it('counts an offline deletion only once it reached the relay, even if someone deleted the same unit', async () => {
    const session = lab();
    await waitFor(converged(session));
    const [a, b] = session.replicas;
    if (!a || !b) throw new Error('two clients');
    session.setConnected('a', false);
    await advance(200);
    // Both delete the same character: B online, A with its cable cut.
    for (const doc of [a.doc, b.doc]) {
      const spot = locate(doc, 'release');
      spot.text.delete(spot.index, 1);
    }
    // B's deletion is on the relay long since; A's is not, though the relay's state has it.
    await advance(3000);
    let history = session.history.capture();
    const fromA = () => history.updates.find((update) => update.client === a.clientId);
    const fromB = history.updates.find((update) => update.client === b.clientId);
    expect(fromB?.reachedAt).toBeDefined();
    expect(fromA()?.reachedAt).toBeUndefined();
    session.setConnected('a', true);
    await waitFor(converged(session));
    await advance(500);
    history = session.history.capture();
    const plugged = history.cables.at(-1);
    expect(plugged?.online).toBe(true);
    expect(fromA()?.reachedAt).toBeGreaterThanOrEqual(plugged?.at ?? Infinity);
    // So the only sync line comes after the cable was plugged back in.
    const { syncs } = buildTimeline(history);
    expect(syncs).toHaveLength(1);
    expect(syncs[0]?.clients).toEqual([a.clientId]);
    expect(syncs[0]?.at).toBeGreaterThanOrEqual(plugged?.at ?? Infinity);
  });

  it('keeps offline spans per client and ends one when its client leaves', async () => {
    const session = lab();
    await waitFor(converged(session));
    session.setClientCount(3);
    await waitFor(converged(session));
    const first = session.replicas[2]?.clientId;
    session.setConnected('c', false);
    await advance(300);
    session.setClientCount(2);
    await advance(300);
    session.setClientCount(3);
    await waitFor(converged(session));
    const second = session.replicas[2]?.clientId;
    expect(second).not.toBe(first);
    const history = session.history.capture();
    const left = history.clients.find((client) => client.clientId === first)?.leftAt;
    expect(left).toBeDefined();
    const timeline = buildTimeline(history);
    // One span, on the first C's lane, closed when it left; the new C was never offline.
    expect(timeline.spans).toEqual([
      expect.objectContaining({ client: first, slot: 'c', to: left, until: 'left' }),
    ]);
    expect(timeline.spans.some((span) => span.client === second)).toBe(false);
  });
});

/** A history written by hand: client 1 and 2 edit a document that starts as "Hello". */
function handHistory() {
  const base = new Y.Doc();
  base.clientID = 9;
  writeBlocks(base, [{ kind: 'paragraph', text: 'Hello' }]);
  const one = new Y.Doc({ gc: false });
  one.clientID = 1;
  const two = new Y.Doc({ gc: false });
  two.clientID = 2;
  const seed = Y.encodeStateAsUpdate(base);
  Y.applyUpdate(one, seed);
  Y.applyUpdate(two, seed);
  let now = 1000;
  const recorder = new HistoryRecorder(() => now);
  recorder.reset({ title: 'Hand', room: 'hand', base: seed });
  recorder.attach({ slot: 'a', letter: 'A', name: 'Client A' }, one, 'remote');
  recorder.attach({ slot: 'b', letter: 'B', name: 'Client B' }, two, 'remote');
  /** Types `text` one character per transaction, `gap` ms apart, at the start or end of `needle`. */
  const typeAt = (doc: Y.Doc, needle: string, edge: 'start' | 'end', text: string, gap = 50) => {
    const spot = locate(doc, needle, edge);
    [...text].forEach((char, offset) => {
      spot.text.insert(spot.index + offset, char);
      now += gap;
    });
  };
  const sync = (from: Y.Doc, to: Y.Doc) => {
    Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), 'remote');
    now += 10;
  };
  return { recorder, one, two, typeAt, sync, tick: (ms: number) => (now += ms) };
}

const plainAt = (replayer: Replayer, position: number) =>
  replayer
    .docAt(position)
    .getXmlFragment(CONTENT_FIELD)
    .toString()
    .replace(/<[^>]*>/g, '');

describe('grouping updates into operations', () => {
  it('joins a run of typing and splits on a pause, a receipt or another place', () => {
    const { recorder, one, two, typeAt, sync, tick } = handHistory();
    typeAt(one, 'Hello', 'end', ' world');
    tick(OP_GAP_MS + 100);
    typeAt(one, 'Hello world', 'end', '!');
    sync(one, two);
    typeAt(two, 'Hello world!', 'end', ' Hi');
    sync(two, one);
    typeAt(one, 'Hello world! Hi', 'end', ' there');
    typeAt(one, 'Hello', 'start', '>');
    const ops = groupOps(recorder.capture());
    expect(ops.map((op) => [op.slot, op.updates.length])).toEqual([
      ['a', 6],
      ['a', 1],
      ['b', 3],
      ['a', 6],
      ['a', 1],
    ]);
    expect(ops.map((op) => op.index)).toEqual([0, 1, 2, 3, 4]);
    expect(ops.every((op) => op.kind === 'ins')).toBe(true);
  });

  it('keeps a run whole while others type elsewhere', () => {
    const { recorder, one, two, sync, tick } = handHistory();
    // Two keystrokes each, exchanged after every one: A at the end, B in front.
    const end = locate(one, 'Hello', 'end');
    end.text.insert(end.index, 'a');
    tick(40);
    sync(one, two);
    locate(two, 'Hello', 'start').text.insert(0, 'x');
    tick(40);
    sync(two, one);
    const after = locate(one, 'Helloa', 'end');
    after.text.insert(after.index, 'b');
    tick(40);
    sync(one, two);
    locate(two, 'xHello', 'start').text.insert(1, 'y');
    const history = recorder.capture();
    const timeline = buildTimeline(history);
    expect(timeline.ops.map((op) => [op.slot, op.updates])).toEqual([
      ['a', [0, 2]],
      ['b', [1, 3]],
    ]);
    // The replay still applies the four keystrokes as they were made.
    const replayer = new Replayer(timeline);
    expect([0, 1, 2, 3, 4].map((position) => plainAt(replayer, position))).toEqual([
      'Hello',
      'Helloa',
      'xHelloa',
      'xHelloab',
      'xyHelloab',
    ]);
    // Stepping by operation stops where each one is complete.
    expect(timeline.stops).toEqual([3, 4]);
  });

  it('starts a new operation when typing builds on text that arrived during the run', () => {
    const { recorder, one, two, sync, tick } = handHistory();
    locate(two, 'Hello', 'start').text.insert(1, 'x');
    tick(40);
    sync(two, one);
    // A types right after B's "x"; B, typing on after its "x", now has A's text to its right.
    locate(one, 'Hxello', 'start').text.insert(2, 'a');
    tick(40);
    sync(one, two);
    locate(two, 'Hxaello', 'start').text.insert(2, 'y');
    const history = recorder.capture();
    const ops = groupOps(history);
    expect(ops.map((op) => [op.slot, op.updates.length])).toEqual([
      ['b', 1],
      ['a', 1],
      ['b', 1],
    ]);
    const replayer = new Replayer(buildTimeline(history));
    expect([0, 1, 2, 3].map((position) => plainAt(replayer, position))).toEqual([
      'Hello',
      'Hxello',
      'Hxaello',
      'Hxyaello',
    ]);
  });

  it('replays updates of one millisecond in the order they were made, whatever the client ids', () => {
    const { recorder, one, two } = handHistory();
    // Client 2 types, client 1 receives it and types right after it, all in one millisecond.
    const spot = locate(two, 'Hello', 'end');
    spot.text.insert(spot.index, 'x');
    Y.applyUpdate(one, Y.encodeStateAsUpdate(two, Y.encodeStateVector(one)), 'remote');
    const after = locate(one, 'Hellox', 'end');
    after.text.insert(after.index, 'y');
    const history = recorder.capture();
    expect(history.updates.map((update) => [update.client, update.at])).toEqual([
      [2, 0],
      [1, 0],
    ]);
    const timeline = buildTimeline(history);
    expect(timeline.ops.map((op) => op.client)).toEqual([2, 1]);
    const replayer = new Replayer(timeline);
    expect([0, 1, 2].map((position) => plainAt(replayer, position))).toEqual([
      'Hello',
      'Hellox',
      'Helloxy',
    ]);
    for (const position of [2, 1, 0, 2]) expect(hasPending(replayer.docAt(position))).toBe(false);
  });

  it('joins erasing with backspace into one deletion', () => {
    const { recorder, one, tick } = handHistory();
    const spot = locate(one, 'Hello', 'start');
    for (let at = 4; at >= 2; at--) {
      spot.text.delete(at, 1);
      tick(40);
    }
    const ops = groupOps(recorder.capture());
    expect(ops).toHaveLength(1);
    expect(ops[0]?.kind).toBe('del');
    expect(ops[0]?.updates).toHaveLength(3);
  });

  it('orders operations by their first update', () => {
    const { recorder, one, two, typeAt } = handHistory();
    typeAt(one, 'Hello', 'end', 'ab', 100);
    typeAt(two, 'Hello', 'start', 'xy', 100);
    typeAt(one, 'Helloab', 'end', 'c', 100);
    const ops = groupOps(recorder.capture());
    // A's "c" carries on its run; the run keeps its place before B's.
    expect(ops.map((op) => [op.slot, op.updates])).toEqual([
      ['a', [0, 1, 4]],
      ['b', [2, 3]],
    ]);
  });

  it('handles a deletion of a long run as ranges', () => {
    const { recorder, one, tick } = handHistory();
    const spot = locate(one, 'Hello', 'end');
    spot.text.insert(spot.index, 'x'.repeat(200_000));
    tick(40);
    spot.text.delete(spot.index, 200_000);
    tick(40);
    spot.text.delete(0, 1);
    const started = performance.now();
    const timeline = buildTimeline(recorder.capture());
    expect(performance.now() - started).toBeLessThan(2000);
    expect(timeline.ops.map((op) => op.kind)).toEqual(['ins', 'del', 'del']);
  });

  it('builds the timeline of a very long history', () => {
    const { recorder, one, tick } = handHistory();
    const spot = locate(one, 'Hello', 'end');
    // Far more operations than a function call takes arguments.
    for (let index = 0; index < 200_000; index++) {
      spot.text.insert(spot.index, 'x');
      tick(OP_GAP_MS + 1);
    }
    const timeline = buildTimeline(recorder.capture());
    expect(timeline.ops).toHaveLength(200_000);
    expect(timeline.duration).toBeGreaterThan(200_000 * OP_GAP_MS);
    // Recording 200,000 edits takes several seconds on a shared runner; this test is about
    // correctness at that size, not speed.
  }, 60_000);
});

const history = (patch: Partial<History>): History => ({
  title: '',
  room: '',
  startedAt: 0,
  duration: 10_000,
  base: new Uint8Array([0, 0]),
  clients: [],
  updates: [],
  cables: [],
  ...patch,
});

const client = (slot: 'a' | 'b' | 'c', clientId: number, leftAt?: number) => ({
  slot,
  letter: slot.toUpperCase(),
  name: `Client ${slot.toUpperCase()}`,
  clientId,
  leftAt,
});

describe('offline spans and syncs', () => {
  it('pairs cuts with plugs per client, ends a span when its client leaves, else at the end', () => {
    const cable = (slot: 'a' | 'b' | 'c', id: number, at: number, online: boolean) => ({
      slot,
      client: id,
      at,
      online,
      position: 0,
    });
    const spans = offlineSpans(
      history({
        clients: [client('a', 1), client('b', 2), client('c', 3, 600), client('c', 4)],
        cables: [
          cable('a', 1, 100, false),
          cable('b', 2, 200, false),
          cable('c', 3, 300, false),
          cable('a', 1, 900, true),
          cable('a', 1, 950, true),
          cable('a', 1, 2000, false),
        ],
      }),
    );
    expect(spans).toEqual([
      { client: 1, slot: 'a', from: 100, to: 900, until: 'plugged' },
      { client: 2, slot: 'b', from: 200, to: 10_000, until: 'end' },
      { client: 3, slot: 'c', from: 300, to: 600, until: 'left' },
      { client: 1, slot: 'a', from: 2000, to: 10_000, until: 'end' },
    ]);
  });

  it('puts one sync line where a backlog of offline edits reached the relay', () => {
    const op = (id: number, offline: boolean, reachedAt: number | undefined): TimelineOp => ({
      index: 0,
      slot: id === 1 ? 'a' : 'b',
      client: id,
      kind: 'ins',
      at: 0,
      end: 0,
      updates: [],
      offline,
      reachedAt,
    });
    const syncs = syncEvents([
      op(1, true, 1000),
      op(1, true, 1100),
      op(2, true, 1250),
      op(1, false, 1300),
      op(2, true, 5000),
      op(2, true, undefined),
    ]);
    expect(syncs).toEqual([
      { at: 1250, clients: [1, 2], ops: 3 },
      { at: 5000, clients: [2], ops: 1 },
    ]);
  });

  it('finds the playhead position for a time, and the time of a position', () => {
    const recorded = history({
      clients: [client('a', 1)],
      updates: [100, 200, 200, 500].map((at) => ({
        slot: 'a' as const,
        client: 1,
        at,
        update: new Uint8Array([0, 0]),
      })),
    });
    expect(positionAt(recorded, 0)).toBe(0);
    expect(positionAt(recorded, 100)).toBe(1);
    expect(positionAt(recorded, 250)).toBe(3);
    expect(positionAt(recorded, 10_000)).toBe(4);
    expect([0, 1, 3, 4].map((position) => timeOf(recorded, position))).toEqual([0, 100, 200, 500]);
  });

  it('has no positions to play in an empty recording', () => {
    const timeline = buildTimeline(history({}));
    expect(timeline.ops).toEqual([]);
    expect(timeline.stops).toEqual([]);
    expect(timeline.duration).toBeGreaterThan(0);
    const replayer = new Replayer(timeline);
    expect(replayer.length).toBe(0);
    expect(hasPending(replayer.docAt(0))).toBe(false);
  });
});

/**
 * A long random history: three clients typing, erasing and syncing now and then, and the states
 * a union of their documents went through, witnessed apart from the recorder.
 */
function longHistory(updates: number, seed = 7) {
  const random = prng(seed);
  const base = new Y.Doc();
  base.clientID = 9;
  writeBlocks(base, [
    { kind: 'heading', text: 'Long run' },
    { kind: 'paragraph', text: 'Start.' },
  ]);
  const seedUpdate = Y.encodeStateAsUpdate(base);
  const docs = [1, 2, 3].map((id) => {
    const doc = new Y.Doc({ gc: false });
    doc.clientID = id;
    Y.applyUpdate(doc, seedUpdate);
    return doc;
  });
  let now = 0;
  vi.setSystemTime(0);
  const recorder = new HistoryRecorder(() => now);
  recorder.reset({ title: 'Long', room: 'long', base: seedUpdate });
  const slots = ['a', 'b', 'c'] as const;
  docs.forEach((doc, index) =>
    recorder.attach(
      { slot: slots[index] ?? 'a', letter: 'ABC'[index] ?? 'A', name: 'x' },
      doc,
      'remote',
    ),
  );
  const states = witness(recorder, docs);
  while (recorder.size < updates) {
    const doc = docs[Math.floor(random() * docs.length)] as Y.Doc;
    const text = doc.getXmlFragment(CONTENT_FIELD).get(1) as Y.XmlElement;
    const node = text.get(0) as Y.XmlText;
    const roll = random();
    if (roll < 0.7 || node.length < 2) {
      node.insert(
        Math.floor(random() * (node.length + 1)),
        'abcdefgh'[Math.floor(random() * 8)] ?? 'a',
      );
    } else if (roll < 0.95) {
      node.delete(Math.floor(random() * node.length), 1);
    } else {
      for (const from of docs) {
        for (const to of docs) {
          if (from !== to)
            Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), 'remote');
        }
      }
    }
    const step = 1 + Math.floor(random() * 300);
    now += step;
    vi.advanceTimersByTime(step);
  }
  return { history: recorder.capture(), states };
}

describe('Replayer', () => {
  it('replays every position of a long history, in any order, to the witnessed states', () => {
    const { history: recorded, states } = longHistory(400);
    expectReplayMatches(recorded, states, { checkpointEvery: 16, checkpointBytes: 8192 });
  });

  it('keeps checkpoints within their byte budget and rebuilds the ones it dropped', () => {
    const { history: recorded, states } = longHistory(400, 9);
    const replayer = new Replayer(buildTimeline(recorded), {
      checkpointEvery: 8,
      checkpointBytes: 6000,
    });
    expect(replayer.cachedBytes).toBeLessThanOrEqual(6000);
    // Early positions were dropped while later ones were made; going back rebuilds them.
    for (const position of [8, 400, 16, 8, 200, 24]) {
      expect(canonicalState(replayer.docAt(position))).toBe(states[position]?.state);
      expect(replayer.cachedBytes).toBeLessThanOrEqual(6000);
    }
    expect(CHECKPOINT_BYTES).toBeGreaterThan(1024 * 1024);
  });

  it('summarizes what each operation inserted and deleted', () => {
    const { recorder, one, typeAt } = handHistory();
    typeAt(one, 'Hello', 'end', ' world');
    const spot = locate(one, 'world', 'end');
    one.transact(() => spot.text.delete(spot.index - 5, 5));
    const replayer = new Replayer(buildTimeline(recorder.capture()));
    const inserted = replayer.summaries[0]?.inserted;
    expect(inserted).toMatchObject({ client: 1, text: ' world', length: 6 });
    expect(replayer.summaries[1]?.deleted).toEqual({ units: 5, text: 'world' });
    const space = inserted?.clock ?? 0;
    expect(replayer.deleterOf(1, space, 7)).toBeUndefined();
    expect(replayer.deleterOf(1, space + 1, 6)).toBeUndefined();
    expect(replayer.deleterOf(1, space + 1, 7)).toMatchObject({
      by: 1,
      op: 1,
      update: 6,
      cascade: false,
    });
  });

  it('credits text that went with a deleted block to who deleted the block', () => {
    const { recorder, one, two, tick } = handHistory();
    // B types inside the paragraph; A, not having it yet, deletes the whole paragraph.
    const spot = locate(two, 'Hello', 'end');
    spot.text.insert(spot.index, ' there');
    tick(100);
    one.getXmlFragment(CONTENT_FIELD).delete(0, 1);
    const timeline = buildTimeline(recorder.capture());
    const replayer = new Replayer(timeline);
    const position = replayer.length;
    const tree = replayTree(replayer.docAt(position), { replayer, position, showDeleted: true });
    const there = segments(tree).filter((segment) => segment.client === 2);
    expect(there.map((segment) => segment.text).join('')).toBe(' there');
    expect(there.every((s) => s.deleted && s.deletedBy === 1 && s.cascade && s.current)).toBe(true);
    const hello = segments(tree).filter((segment) => segment.seed);
    expect(hello.every((s) => s.deleted && s.deletedBy === 1 && !s.cascade)).toBe(true);
    const deletion = timeline.ops[1] as TimelineOp;
    const summary = replayer.summaries[1];
    expect(summary?.deleted?.text).toContain('Hello');
    expect(summary?.cascaded).toEqual({ units: 6, text: ' there' });
    expect(describeOp(deletion, summary, String).cascade).toBe(
      '6 units went with a deleted block: " there"',
    );
  });

  it('credits text typed into a block deleted before to who deleted the block', () => {
    const { recorder, one, two, tick } = handHistory();
    one.getXmlFragment(CONTENT_FIELD).delete(0, 1);
    tick(100);
    // B has not seen the deletion and types into the paragraph.
    const spot = locate(two, 'Hello', 'end');
    spot.text.insert(spot.index, '!');
    const timeline = buildTimeline(recorder.capture());
    const replayer = new Replayer(timeline);
    const position = replayer.length;
    const tree = replayTree(replayer.docAt(position), { replayer, position, showDeleted: true });
    const bang = segments(tree).find((segment) => segment.client === 2);
    expect(bang).toMatchObject({ text: '!', deleted: true, deletedBy: 1, cascade: true });
    const typed = timeline.ops[1] as TimelineOp;
    const summary = replayer.summaries[1];
    expect(summary?.deleted).toBeNull();
    expect(summary?.cascaded).toEqual({ units: 1, text: '!' });
    expect(describeOp(typed, summary, String).verb).toBe('inserted');
  });

  it('keeps bold and italic and leaves other formatting out', () => {
    const { recorder, one, tick } = handHistory();
    const { text } = locate(one, 'Hello');
    text.format(0, 2, { bold: {} });
    tick(50);
    text.format(1, 3, { italic: {} });
    tick(50);
    text.format(4, 1, { strike: {} });
    const replayer = new Replayer(buildTimeline(recorder.capture()));
    const position = replayer.length;
    const tree = replayTree(replayer.docAt(position), { replayer, position, showDeleted: true });
    expect(segments(tree).map((segment) => [segment.text, segment.marks])).toEqual([
      ['H', ['bold']],
      ['e', ['bold', 'italic']],
      ['ll', ['italic']],
      ['o', []],
    ]);
    // Before the formatting, plain text.
    const start = replayTree(replayer.docAt(0), { replayer, position: 0, showDeleted: true });
    expect(segments(start).map((segment) => segment.marks)).toEqual([[]]);
  });

  it('refuses a recording whose updates build on changes it does not have', () => {
    const { recorder, one, typeAt } = handHistory();
    typeAt(one, 'Hello', 'end', ' world');
    const recorded = recorder.capture();
    const broken = { ...recorded, updates: recorded.updates.slice(1) };
    expect(() => new Replayer(buildTimeline(broken))).toThrow(ReplayError);
  });

  it('stays fast on a 5,000-update history', () => {
    const { history: recorded } = longHistory(5000);
    vi.useRealTimers();
    const built = performance.now();
    const timeline = buildTimeline(recorded);
    const replayer = new Replayer(timeline);
    const buildMs = performance.now() - built;
    const random = prng(11);
    const samples: number[] = [];
    for (let step = 0; step < 200; step++) {
      const position = Math.floor(random() * (replayer.length + 1));
      const start = performance.now();
      const doc = replayer.docAt(position);
      treeText(replayTree(doc, { replayer, position, showDeleted: true }));
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.floor(samples.length * 0.95)] ?? 0;
    console.info(
      `timeline perf: ${timeline.history.updates.length} updates, ${timeline.ops.length} ops, ` +
        `build ${buildMs.toFixed(0)} ms, random scrub median ${samples[100]?.toFixed(2)} ms, ` +
        `p95 ${p95.toFixed(2)} ms, max ${samples.at(-1)?.toFixed(2)} ms, ` +
        `checkpoints ${(replayer.cachedBytes / 1024).toFixed(0)} KiB`,
    );
    expect(timeline.history.updates).toHaveLength(5000);
    // A frame is 16 ms; a scrub step must fit comfortably, with room for slower machines.
    expect(p95).toBeLessThan(50);
  });
});

describe('unit ranges', () => {
  it('splits a range by what an index covers and subtracts it', () => {
    const index = indexRanges([
      { client: 1, clock: 2, len: 2 },
      { client: 1, clock: 4, len: 1 },
      { client: 1, clock: 8, len: 2 },
      { client: 2, clock: 0, len: 5 },
    ]);
    expect(splitByIndex(index, 1, 0, 9)).toEqual({
      covered: [
        [2, 5],
        [8, 9],
      ],
      uncovered: [
        [0, 2],
        [5, 8],
      ],
    });
    expect(subtractRanges([{ client: 1, clock: 3, len: 4 }], index)).toEqual([
      { client: 1, clock: 5, len: 2 },
    ]);
    expect(subtractRanges([{ client: 2, clock: 1, len: 3 }], index)).toEqual([]);
  });
});
