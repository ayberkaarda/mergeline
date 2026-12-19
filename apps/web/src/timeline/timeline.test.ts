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
  positionAt,
  syncEvents,
  type TimelineOp,
} from './derive';
import { type History, HistoryRecorder } from './history';
import { replayTree, treeText, type ReplayNode, type Segment } from './render';
import { Replayer } from './replay';
import { parseHistory, serializeHistory } from './store';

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

/** Plays a scenario to the end and waits until every client has the same state. */
async function recordScenario(id: string, seed = 1) {
  const session = lab(seed);
  await waitFor(converged(session));
  await drive(session.play(scenarioById(id)));
  await waitFor(converged(session));
  return { session, history: session.history.capture() };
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

describe('HistoryRecorder in the lab', () => {
  it('records every client update with its time, the cable cut and delivery to the relay', async () => {
    const { session, history } = await recordScenario('same-sentence');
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
    expect(history.cables.map((cable) => [cable.slot, cable.online])).toEqual([
      ['a', false],
      ['a', true],
    ]);
    // Updates made while cut off reached the relay only after the cable was plugged back in.
    const plugged = history.cables[1]?.at ?? 0;
    for (const update of history.updates.filter((u) => u.slot === 'a')) {
      expect(update.reachedAt).toBeGreaterThanOrEqual(plugged);
    }
  });

  it('replays to exactly the state every client converged to', async () => {
    const { session, history } = await recordScenario('delete-edit');
    const timeline = buildTimeline(history);
    const replayer = new Replayer(timeline);
    const end = replayer.docAt(replayer.length);
    for (const replica of session.replicas) {
      expect(canonicalState(end)).toBe(canonicalState(replica.doc));
    }
    // The start is the scenario's starting content.
    const start = replayer.docAt(0);
    expect(start.getXmlFragment(CONTENT_FIELD).toString()).toContain('Tiles: matte, large format');
    expect(start.getXmlFragment(CONTENT_FIELD).toString()).not.toContain('grout');
  });

  it('derives the offline span, the offline ops and the sync that delivered them', async () => {
    const { history } = await recordScenario('delete-edit');
    const timeline = buildTimeline(history);
    expect(timeline.spans).toHaveLength(1);
    const [span] = timeline.spans;
    expect(span?.slot).toBe('b');
    const offline = timeline.ops.filter((op) => op.offline);
    expect(offline.length).toBeGreaterThan(0);
    expect(offline.every((op) => op.slot === 'b')).toBe(true);
    // Edits made offline still sit inside the span on B's lane.
    for (const op of offline) {
      expect(op.at).toBeGreaterThanOrEqual(span?.from ?? Infinity);
      expect(op.at).toBeLessThanOrEqual(span?.to ?? -Infinity);
    }
    // One sync: B's backlog reaching the relay after the cable came back.
    expect(timeline.syncs).toHaveLength(1);
    expect(timeline.syncs[0]?.slots).toEqual(['b']);
    expect(timeline.syncs[0]?.ops).toBe(offline.length);
    expect(timeline.syncs[0]?.at).toBeGreaterThanOrEqual(span?.to ?? Infinity);
    // A's deletion of the tiles line was made online.
    expect(timeline.ops.some((op) => op.slot === 'a' && op.kind === 'del' && !op.offline)).toBe(
      true,
    );
  });

  it('attributes text to the client that inserted it and deletions to who deleted', async () => {
    const { session, history } = await recordScenario('same-sentence');
    const [a, b] = session.replicas;
    const replayer = new Replayer(buildTimeline(history));
    const position = replayer.length;
    const doc = replayer.docAt(position);
    const tree = replayTree(doc, { replayer, position, showDeleted: true });
    expect(textBy(tree, a?.clientId ?? 0)).toBe('signed ');
    expect(textBy(tree, b?.clientId ?? 0)).toBe('tested by ');
    const ghost = segments(tree).filter((segment) => segment.deleted);
    expect(ghost.map((segment) => segment.text).join('')).toBe('on ');
    expect(ghost.every((segment) => segment.deletedBy === b?.clientId && segment.seed)).toBe(true);
    // Hidden deleted text leaves the visible text the clients show.
    const visible = treeText(replayTree(doc, { replayer, position, showDeleted: false }));
    expect(visible).toContain('Ship the signed tested release by Friday.');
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
    const ops = groupOps(recorder.capture());
    expect(ops.map((op) => [op.slot, op.updates.length])).toEqual([
      ['a', 2],
      ['b', 2],
    ]);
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
    // Every position replays without waiting for anything that comes later.
    const replayer = new Replayer(buildTimeline(history));
    const texts = [0, 1, 2, 3].map((position) =>
      replayer.docAt(position).getXmlFragment(CONTENT_FIELD).toString(),
    );
    expect(texts.map((text) => text.replace(/<[^>]*>/g, ''))).toEqual([
      'Hello',
      'Hxello',
      'Hxaello',
      'Hxyaello',
    ]);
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

  it('orders operations by when they started', () => {
    const { recorder, one, two, typeAt } = handHistory();
    typeAt(one, 'Hello', 'end', 'ab', 100);
    typeAt(two, 'Hello', 'start', 'xy', 100);
    typeAt(one, 'Helloab', 'end', 'c', 100);
    const ops = groupOps(recorder.capture());
    expect(ops.map((op) => op.slot)).toEqual(['a', 'b']);
    expect(ops.map((op) => op.at)).toEqual([...ops.map((op) => op.at)].sort((x, y) => x - y));
  });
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
  receipts: [],
  ...patch,
});

describe('offline spans and syncs', () => {
  it('pairs cuts with plugs and leaves an unplugged cable open to the end', () => {
    const spans = offlineSpans(
      history({
        cables: [
          { slot: 'a', at: 100, online: false },
          { slot: 'b', at: 200, online: false },
          { slot: 'a', at: 900, online: true },
          { slot: 'a', at: 950, online: true },
          { slot: 'a', at: 2000, online: false },
        ],
      }),
    );
    expect(spans).toEqual([
      { slot: 'a', from: 100, to: 900, open: false },
      { slot: 'b', from: 200, to: 10_000, open: true },
      { slot: 'a', from: 2000, to: 10_000, open: true },
    ]);
  });

  it('puts one sync line where a backlog of offline edits reached the relay', () => {
    const op = (slot: 'a' | 'b', offline: boolean, reachedAt: number | undefined): TimelineOp => ({
      index: 0,
      slot,
      client: slot === 'a' ? 1 : 2,
      kind: 'ins',
      at: 0,
      end: 0,
      updates: [],
      offline,
      reachedAt,
    });
    const syncs = syncEvents([
      op('a', true, 1000),
      op('a', true, 1100),
      op('b', true, 1250),
      op('a', false, 1300),
      op('b', true, 5000),
      op('b', true, undefined),
    ]);
    expect(syncs).toEqual([
      { at: 1250, slots: ['a', 'b'], ops: 3 },
      { at: 5000, slots: ['b'], ops: 1 },
    ]);
  });

  it('finds the playhead position for a time', () => {
    const ops = [100, 200, 200, 500].map((at, index) => ({ at, index }) as TimelineOp);
    expect(positionAt(ops, 0)).toBe(0);
    expect(positionAt(ops, 100)).toBe(1);
    expect(positionAt(ops, 250)).toBe(3);
    expect(positionAt(ops, 10_000)).toBe(4);
  });
});

/** A long random history: three clients typing, erasing and syncing now and then. */
function longHistory(updates: number, seed = 7): History {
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
    now += 1 + Math.floor(random() * 300);
  }
  return recorder.capture();
}

describe('Replayer', () => {
  it('replays every position, in any order, to the state of applying the ops one by one', () => {
    const timeline = buildTimeline(longHistory(400));
    const replayer = new Replayer(timeline, { snapshotEvery: 16 });
    const incremental = new Y.Doc({ gc: false });
    Y.applyUpdate(incremental, timeline.history.base);
    const expected = [canonicalState(incremental)];
    for (const op of timeline.ops) {
      for (const update of op.updates) Y.applyUpdate(incremental, update);
      expected.push(canonicalState(incremental));
    }
    expect(expected).toHaveLength(replayer.length + 1);
    // Forward, backward and jumping around: snapshots and the forward shortcut agree.
    const order = [...expected.keys()];
    const random = prng(3);
    const shuffled = [...order].sort(() => random() - 0.5);
    for (const position of [...order, ...[...order].reverse(), ...shuffled]) {
      expect(canonicalState(replayer.docAt(position))).toBe(expected[position]);
    }
  });

  it('summarizes what each operation inserted and deleted', () => {
    const { recorder, one, typeAt } = handHistory();
    typeAt(one, 'Hello', 'end', ' world');
    const spot = locate(one, 'world', 'end');
    one.transact(() => spot.text.delete(spot.index - 5, 5));
    const replayer = new Replayer(buildTimeline(recorder.capture()));
    expect(replayer.summaries[0]?.inserted).toMatchObject({ client: 1, text: ' world', length: 6 });
    expect(replayer.summaries[1]?.deleted).toEqual({ units: 5, text: 'world' });
    expect(replayer.deleterOf(1, replayer.summaries[0]?.inserted?.clock ?? 0, 2)).toBeUndefined();
  });

  it('stays fast on a 5,000-update history', () => {
    vi.useRealTimers();
    const built = performance.now();
    const timeline = buildTimeline(longHistory(5000));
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
      `timeline perf: ${timeline.history.updates.length} updates, ${replayer.length} ops, ` +
        `build ${buildMs.toFixed(0)} ms, random scrub median ${samples[100]?.toFixed(2)} ms, ` +
        `p95 ${p95.toFixed(2)} ms, max ${samples.at(-1)?.toFixed(2)} ms`,
    );
    expect(timeline.history.updates).toHaveLength(5000);
    // A frame is 16 ms; a scrub step must fit comfortably, with room for slower machines.
    expect(p95).toBeLessThan(50);
  });
});

describe('handing a recording over', () => {
  it('survives serialization', () => {
    const { recorder, one, typeAt } = handHistory();
    typeAt(one, 'Hello', 'end', '!');
    const captured = recorder.capture();
    const parsed = parseHistory(serializeHistory(captured));
    expect(parsed).toEqual(captured);
    expect(parseHistory('{"nope":1}')).toBeNull();
    expect(parseHistory('not json')).toBeNull();
  });
});
