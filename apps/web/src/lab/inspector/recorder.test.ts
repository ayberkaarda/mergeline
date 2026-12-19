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

    // A deletion names its actor only where that is known.
    const before = Y.encodeStateVector(b);
    a.getText('t').delete(0, 1);
    const deletion = Y.encodeStateAsUpdate(a, before);
    await relayLog.appendUpdate('room', deletion, 'client-A');
    Y.applyUpdate(b, deletion, remote);
    const lastDel = (party: 'a' | 'b' | 'relay') =>
      recorder.rows(party).findLast((row) => row.kind === 'del');
    expect(lastDel('a')).toMatchObject({ actor: A, content: 'h' });
    expect(lastDel('relay')?.actor).toBe(A);
    expect(lastDel('b')).toMatchObject({ actor: undefined, content: 'h' });

    recorder.detach('b');
    expect(recorder.label(B)).toBe(String(B));
    expect(recorder.slotOf(B)).toBe('b');
    expect(recorder.rows('b')).toEqual([]);
    stop();
  });
});
