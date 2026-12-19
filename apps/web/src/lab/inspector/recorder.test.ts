import { walkItems, decisiveTie, findTies, rangeText } from '@mergeline/inspector';
import { CONTENT_FIELD } from '@mergeline/editor';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { locate, writeBlocks } from '../content';
import { DEFAULT_SCENARIO } from '../scenarios';
import { InspectorRecorder } from './recorder';

const A = 1873;
const B = 4120;

function replica(clientId: number): Y.Doc {
  const doc = new Y.Doc({ gc: false });
  doc.clientID = clientId;
  return doc;
}

function typeBefore(doc: Y.Doc, needle: string, text: string) {
  const spot = locate(doc, needle, 'start');
  let index = spot.index;
  for (const char of text) spot.text.insert(index++, char);
}

describe('inspecting the lab document', () => {
  it('finds the decisive pair of the same-sentence scenario in its real starting content', () => {
    const a = replica(A);
    const b = replica(B);
    writeBlocks(a, DEFAULT_SCENARIO.content);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    typeBefore(a, 'release', 'signed ');
    typeBefore(b, 'release', 'tested ');
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
    const label = (client: number) => (client === A ? 'A' : client === B ? 'B' : String(client));
    for (const doc of [a, b]) {
      const walk = walkItems(doc.getXmlFragment(CONTENT_FIELD));
      expect(walk.blocks.map((block) => block.path.at(-1))).toEqual([
        'heading',
        'paragraph',
        'paragraph',
        'paragraph',
      ]);
      const tie = decisiveTie(findTies(walk.items));
      expect(tie?.left.content).toBe('signed ');
      expect(tie?.right.content).toBe('tested ');
      expect(rangeText(B, tie?.right.clock ?? -1, tie?.right.length ?? 0, label)).toBe('B:0–6');
      expect(tie?.originItem?.content).toBe('Ship the release on Friday.'.slice(0, 9));
    }
  });
});

describe('recorder', () => {
  it('logs local and remote updates per party and mirrors the relay', async () => {
    const recorder = new InspectorRecorder();
    recorder.reset('room');
    const a = replica(A);
    const b = replica(B);
    const remote = {};
    recorder.attach('a', 'A', a, remote);
    recorder.attach('b', 'B', b, remote);
    const relayLog = recorder.createRelayLog();
    let notified = 0;
    const stop = recorder.subscribe(() => notified++);

    a.getText('t').insert(0, 'hi');
    const update = Y.encodeStateAsUpdate(a);
    await relayLog.appendUpdate('room', update, 'client-A');
    Y.applyUpdate(b, update, remote);
    recorder.network('a', 'cable cut on A');

    expect(recorder.rows('a').map((row) => [row.kind, row.source])).toEqual([
      ['ins', 'local'],
      ['net', 'local'],
    ]);
    expect(recorder.rows('b').map((row) => [row.kind, row.source, row.from])).toEqual([
      ['ins', 'remote', 'relay'],
    ]);
    expect(recorder.rows('relay').map((row) => [row.kind, row.from])).toEqual([['ins', 'A']]);
    expect(recorder.relayDoc.getText('t').toString()).toBe('hi');
    expect(recorder.parties().map((party) => party.key)).toEqual(['a', 'b', 'relay']);
    expect(notified).toBeGreaterThanOrEqual(4);

    // A deletion names its actor only where that is known: the client's own deletions. The
    // relay knows who sent it, not who deleted.
    const before = Y.encodeStateVector(b);
    a.getText('t').delete(0, 1);
    const deletion = Y.encodeStateAsUpdate(a, before);
    await relayLog.appendUpdate('room', deletion, 'client-A');
    Y.applyUpdate(b, deletion, remote);
    const lastDel = (party: 'a' | 'b' | 'relay') =>
      recorder.rows(party).findLast((row) => row.kind === 'del');
    expect(lastDel('a')).toMatchObject({ actor: A, content: 'h' });
    expect(lastDel('relay')).toMatchObject({ actor: undefined, from: 'A', content: 'h' });
    expect(lastDel('b')).toMatchObject({ actor: undefined, content: 'h' });

    recorder.detach('b');
    expect(recorder.label(B)).toBe(String(B));
    expect(recorder.slotOf(B)).toBe('b');
    expect(recorder.rows('b')).toEqual([]);
    stop();
  });
});

describe('relay rows', () => {
  it('list only what a replayed delete set adds and never credit the sender as deleter', async () => {
    const recorder = new InspectorRecorder();
    recorder.reset('room');
    const relayLog = recorder.createRelayLog();
    const a = replica(A);
    const b = replica(B);
    a.getText('t').insert(0, 'abcdef');
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    await relayLog.appendUpdate('room', Y.encodeStateAsUpdate(a), 'client-A');

    // B deletes "b"; the relay stores it and A receives it.
    const relayState = () => Y.encodeStateVector(recorder.relayDoc);
    b.getText('t').delete(1, 1);
    await relayLog.appendUpdate('room', Y.encodeStateAsUpdate(b, relayState()), 'client-B');
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    // A deletes "e" offline and reconnects: its catch-up carries its whole delete set.
    a.getText('t').delete(3, 1);
    const replay = Y.encodeStateAsUpdate(a, relayState());
    await relayLog.appendUpdate('room', replay, 'client-A');

    const deletions = recorder
      .rows('relay')
      .filter((row) => row.kind === 'del')
      .map(({ from, actor, clock, length, content }) => ({ from, actor, clock, length, content }));
    expect(deletions).toEqual([
      { from: 'B', actor: undefined, clock: 1, length: 1, content: 'b' },
      { from: 'A', actor: undefined, clock: 4, length: 1, content: 'e' },
    ]);
    expect(recorder.relayDoc.getText('t').toString()).toBe('acdf');
  });

  it('ignore an append that finishes after a reset', async () => {
    const recorder = new InspectorRecorder();
    recorder.reset('room');
    const stale = recorder.createRelayLog();
    const old = replica(A);
    old.getText('t').insert(0, 'old');
    // The append resolves after the reset below, in the same room.
    const late = stale.appendUpdate('room', Y.encodeStateAsUpdate(old), 'client-A');
    recorder.reset('room');
    const relayLog = recorder.createRelayLog();
    const fresh = replica(B);
    fresh.getText('t').insert(0, 'new');
    const current = relayLog.appendUpdate('room', Y.encodeStateAsUpdate(fresh), 'client-B');
    await Promise.all([late, current]);
    expect(recorder.relayDoc.getText('t').toString()).toBe('new');
    expect(recorder.rows('relay').map((row) => [row.kind, row.from, row.content])).toEqual([
      ['ins', 'B', 'new'],
    ]);
  });

  it('log nothing for an update the relay already holds', async () => {
    const recorder = new InspectorRecorder();
    recorder.reset('room');
    const relayLog = recorder.createRelayLog();
    const a = replica(A);
    a.getText('t').insert(0, 'seed');
    await relayLog.appendUpdate('room', Y.encodeStateAsUpdate(a));
    await relayLog.appendUpdate('room', Y.encodeStateAsUpdate(a));
    expect(recorder.rows('relay')).toHaveLength(1);
  });
});

describe('derived state', () => {
  it('is cached per document until the party changes', () => {
    const recorder = new InspectorRecorder();
    recorder.reset('room');
    const a = replica(A);
    recorder.attach('a', 'A', a, {});
    let runs = 0;
    const read = () =>
      recorder.derive('a', a, 'text', (doc) => {
        runs++;
        return doc.getText('t').toString();
      });
    expect(read()).toBe('');
    expect(read()).toBe('');
    expect(runs).toBe(1);
    a.getText('t').insert(0, 'x');
    expect(read()).toBe('x');
    expect(runs).toBe(2);
  });
});
