import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { locate, plain, textNodes, writeBlocks } from '../content';
import { deficits, deleteRanges, gapSize, unionVector, vectorDelta } from './clocks';
import { decisiveTie, findTies } from './decisive';
import { idText, printable, rangeText } from './ids';
import { walkItems } from './items';
import { decodeOps, extendRun, OpLog, type OpRecord, storedText } from './oplog';
import { InspectorRecorder } from './recorder';
import { RingBuffer } from './ring';

const A = 1873;
const B = 4120;
const C = 5096;
const label = (client: number) =>
  client === A ? 'A' : client === B ? 'B' : client === C ? 'C' : String(client);

function replica(clientId: number): Y.Doc {
  const doc = new Y.Doc({ gc: false });
  doc.clientID = clientId;
  return doc;
}

/** Types one character per transaction, the way the editor and the lab scripts do. */
function typeBefore(doc: Y.Doc, needle: string, text: string) {
  const spot = locate(doc, needle, 'start');
  let index = spot.index;
  for (const char of text) spot.text.insert(index++, char);
}

function sync(...docs: Y.Doc[]) {
  for (const from of docs) {
    for (const to of docs) {
      if (from !== to) Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
    }
  }
}

/** The same-sentence scenario: A and B both type in front of "release" without seeing each other. */
function sameSentence() {
  const a = replica(A);
  const b = replica(B);
  writeBlocks(a, [{ kind: 'paragraph', text: 'Ship the release on Friday.' }]);
  sync(a, b);
  typeBefore(a, 'release', 'signed ');
  typeBefore(b, 'release', 'tested ');
  const on = locate(b, 'on ', 'start');
  on.text.delete(on.index, 3);
  sync(a, b);
  return { a, b };
}

const paragraph = (doc: Y.Doc) => plain(textNodes(doc)[0] as Y.XmlText);

describe('item walker', () => {
  it('lists the items of each text node in document order, tombstones included', () => {
    const { a, b } = sameSentence();
    expect(paragraph(a)).toBe('Ship the signed tested release Friday.');
    const walk = walkItems(a);
    expect(walk.blocks).toHaveLength(1);
    const block = walk.blocks[0];
    expect(block?.path).toEqual(['paragraph']);
    const texts = block?.items.map((item) => item.content);
    expect(texts).toEqual(['Ship the ', 'signed ', 'tested ', 'release ', 'on ', 'Friday.']);
    const tomb = block?.items.find((item) => item.deleted);
    expect(tomb).toMatchObject({ content: 'on ', client: A, length: 3 });
    // Both replicas hold the same list.
    const strip = (doc: Y.Doc) =>
      walkItems(doc).items.map(({ client, clock, length, deleted }) => ({
        client,
        clock,
        length,
        deleted,
      }));
    expect(strip(b)).toEqual(strip(a));
  });

  it('records the left and right origins of every run', () => {
    const { a } = sameSentence();
    const items = walkItems(a).blocks[0]?.items ?? [];
    const signed = items.find((item) => item.content === 'signed ');
    const tested = items.find((item) => item.content === 'tested ');
    const ship = items[0];
    expect(ship && signed && tested).toBeTruthy();
    if (!ship || !signed || !tested) return;
    // Both were typed after "Ship the " and before "release".
    expect(signed.origin).toEqual({ client: A, clock: ship.clock + ship.length - 1 });
    expect(signed.rightOrigin).toEqual({ client: A, clock: ship.clock + ship.length });
    expect(tested.origin).toEqual(signed.origin);
    expect(tested.rightOrigin).toEqual(signed.rightOrigin);
    expect(tested).toMatchObject({ client: B, clock: 0, length: 7 });
  });

  it('shows collected content as gone when the store garbage-collects', () => {
    const doc = new Y.Doc({ gc: true });
    doc.clientID = A;
    writeBlocks(doc, [{ kind: 'paragraph', text: 'keep drop keep' }]);
    const spot = locate(doc, 'drop ', 'start');
    spot.text.delete(spot.index, 5);
    const items = walkItems(doc).blocks[0]?.items ?? [];
    const gone = items.find((item) => item.deleted);
    expect(gone).toMatchObject({ content: null, contentKind: 'collected', length: 5 });
  });

  it('walks into deleted elements and marks their text as deleted', () => {
    const a = replica(A);
    writeBlocks(a, [{ kind: 'bullets', items: ['first', 'second'] }]);
    const list = a.getXmlFragment('content').get(0) as Y.XmlElement;
    list.delete(1, 1);
    const walk = walkItems(a);
    expect(walk.blocks.map((block) => [block.path.join('>'), block.deleted])).toEqual([
      ['bulletList>listItem>paragraph', false],
      ['bulletList>listItem>paragraph', true],
    ]);
    expect(walk.blocks[1]?.items[0]?.content).toBe('second');
  });
});

describe('decisive item', () => {
  it('finds the tie of the same-sentence scenario and the client-id rule that ordered it', () => {
    const { a, b } = sameSentence();
    for (const doc of [a, b]) {
      const ties = findTies(walkItems(doc).items);
      expect(ties).toHaveLength(1);
      const tie = decisiveTie(ties);
      expect(tie?.left).toMatchObject({ client: A, content: 'signed ' });
      expect(tie?.right).toMatchObject({ client: B, clock: 0, content: 'tested ' });
      expect(tie?.originItem?.content).toBe('Ship the ');
      expect(tie?.rightOriginItem?.content).toBe('release ');
      expect(rangeText(B, tie?.right.clock ?? -1, tie?.right.length ?? 0, label)).toBe('B:0–6');
    }
  });

  it('puts the lower client id left whichever replica integrates first', () => {
    for (const order of [
      [A, B],
      [B, A],
    ]) {
      const base = replica(9);
      writeBlocks(base, [{ kind: 'paragraph', text: 'xy' }]);
      const seed = Y.encodeStateAsUpdate(base);
      const docs = order.map((id) => {
        const doc = replica(id);
        Y.applyUpdate(doc, seed);
        typeBefore(doc, 'y', id === A ? 'a' : 'b');
        return doc;
      });
      sync(...docs);
      for (const doc of docs) {
        expect(paragraph(doc)).toBe('xaby');
        const tie = decisiveTie(findTies(walkItems(doc).items));
        expect([tie?.left.client, tie?.right.client]).toEqual([A, B]);
      }
    }
  });

  it('chains three concurrent inserts into two ties', () => {
    const base = replica(9);
    writeBlocks(base, [{ kind: 'paragraph', text: 'xy' }]);
    const seed = Y.encodeStateAsUpdate(base);
    const docs = [C, A, B].map((id) => {
      const doc = replica(id);
      Y.applyUpdate(doc, seed);
      typeBefore(doc, 'y', label(id).toLowerCase());
      return doc;
    });
    sync(...docs);
    const ties = findTies(walkItems(docs[0] as Y.Doc).items);
    expect(ties.map((tie) => [tie.left.client, tie.right.client])).toEqual([
      [A, B],
      [B, C],
    ]);
  });

  it('reports nothing when the second author had seen the first insert', () => {
    const a = replica(A);
    const b = replica(B);
    writeBlocks(a, [{ kind: 'paragraph', text: 'xy' }]);
    sync(a, b);
    typeBefore(a, 'y', 'a');
    sync(a, b);
    // B types at the same spot, in front of A's text: its right origin is A's item.
    typeBefore(b, 'ay', 'b');
    sync(a, b);
    expect(paragraph(a)).toBe('xbay');
    expect(findTies(walkItems(a).items)).toEqual([]);
  });

  it('ignores a run split by a later insert', () => {
    const a = replica(A);
    const b = replica(B);
    writeBlocks(a, [{ kind: 'paragraph', text: 'xy' }]);
    sync(a, b);
    typeBefore(a, 'y', 'abc');
    sync(a, b);
    typeBefore(b, 'c', 'Z');
    sync(a, b);
    expect(paragraph(a)).toBe('xabZcy');
    expect(findTies(walkItems(a).items)).toEqual([]);
  });

  it('prefers a visible tie over one between tombstones', () => {
    const { a } = sameSentence();
    const ties = findTies(walkItems(a).items);
    const tomb = { ...ties[0]!, left: { ...ties[0]!.left, deleted: true } };
    expect(decisiveTie([ties[0]!, tomb])).toBe(ties[0]);
  });
});

describe('ring buffer', () => {
  it('keeps the newest entries and counts every push', () => {
    const ring = new RingBuffer<number>(3);
    for (let value = 1; value <= 5; value++) ring.push(value);
    expect(ring.toArray()).toEqual([3, 4, 5]);
    expect(ring.size).toBe(3);
    expect(ring.total).toBe(5);
    expect(ring.last()).toBe(5);
    ring.replaceLast(50);
    expect(ring.toArray()).toEqual([3, 4, 50]);
    ring.clear();
    expect(ring.toArray()).toEqual([]);
    expect(ring.last()).toBeUndefined();
  });

  it('rejects a capacity below one', () => {
    expect(() => new RingBuffer(0)).toThrow(RangeError);
  });
});

describe('op log', () => {
  const base = {
    at: 1000,
    source: 'local' as const,
    from: undefined,
    actor: undefined,
    note: undefined,
    origin: null,
    rightOrigin: null,
    contentKind: 'text' as const,
  };

  it('decodes insertions with origins and deletions with their stored text', () => {
    const { a } = sameSentence();
    const update = Y.encodeStateAsUpdate(a);
    const ops = decodeOps(update, a);
    const tested = ops.find((op) => op.kind === 'ins' && op.client === B);
    expect(tested).toMatchObject({ content: 'tested ', clock: 0, length: 7 });
    const deletion = ops.find((op) => op.kind === 'del');
    expect(deletion).toMatchObject({ client: A, length: 3, content: 'on ' });
    expect(storedText(a, B, 2, 3)).toBe('ste');
    expect(storedText(a, 999, 0, 1)).toBeNull();
  });

  it('folds a run of typing into one row and keeps the numbering', () => {
    const doc = replica(A);
    writeBlocks(doc, [{ kind: 'paragraph', text: 'xy' }]);
    const log = new OpLog(500);
    doc.on('update', (update: Uint8Array) => {
      for (const op of decodeOps(update, doc)) log.add({ ...base, ...op });
    });
    typeBefore(doc, 'y', 'run');
    const spot = locate(doc, 'run', 'start');
    for (let left = 3; left > 0; left--) spot.text.delete(spot.index + left - 1, 1);
    const rows = log.rows();
    expect(rows.map((row) => [row.kind, row.content, row.length])).toEqual([
      ['ins', 'run', 3],
      ['del', 'run', 3],
    ]);
    expect(rows.map((row) => row.seq)).toEqual([1, 2]);
  });

  it('does not fold rows from different sources, clients or after a pause', () => {
    const row = (patch: Partial<OpRecord>): OpRecord => ({
      ...base,
      kind: 'ins',
      client: A,
      clock: 10,
      length: 1,
      content: 'a',
      seq: 1,
      rev: 0,
      ...patch,
    });
    const first = row({});
    const next = row({ clock: 11, content: 'b', origin: { client: A, clock: 10 } });
    expect(extendRun(first, next)?.content).toBe('ab');
    expect(extendRun(first, { ...next, source: 'remote' })).toBeUndefined();
    expect(extendRun(first, { ...next, client: B })).toBeUndefined();
    expect(extendRun(first, { ...next, at: first.at + 5000 })).toBeUndefined();
    expect(extendRun(first, { ...next, origin: { client: A, clock: 3 } })).toBeUndefined();
  });

  it('stays bounded on a long run', () => {
    const log = new OpLog(500);
    for (let index = 0; index < 2000; index++) {
      log.add({ ...base, kind: 'net', client: A, clock: 0, length: 0, content: null, note: 'x' });
    }
    expect(log.size).toBe(500);
    expect(log.total).toBe(2000);
    expect(log.rows()[0]?.seq).toBe(1501);
  });
});

describe('clocks', () => {
  it('compares a party with the followed one in both directions', () => {
    const followed = new Map([
      [A, 34],
      [B, 0],
    ]);
    const other = new Map([
      [A, 27],
      [B, 9],
    ]);
    const delta = vectorDelta(followed, other);
    expect(delta.lacks).toEqual([{ client: A, from: 27, to: 34 }]);
    expect(delta.extra).toEqual([{ client: B, from: 0, to: 9 }]);
    expect(gapSize(delta.lacks)).toBe(7);
    expect(vectorDelta(followed, followed)).toEqual({ lacks: [], extra: [] });
  });

  it('marks how far each party is behind the union', () => {
    const vectors = [
      new Map([[A, 34]]),
      new Map([
        [A, 27],
        [B, 9],
      ]),
    ];
    const union = unionVector(vectors);
    expect([...union]).toEqual([
      [A, 34],
      [B, 9],
    ]);
    expect([...deficits(vectors[0]!, union)]).toEqual([[B, 9]]);
    expect([...deficits(vectors[1]!, union)]).toEqual([[A, 7]]);
  });

  it('lists merged delete ranges per client', () => {
    const { a } = sameSentence();
    const ranges = deleteRanges(a);
    expect([...ranges.keys()]).toEqual([A]);
    expect(ranges.get(A)?.[0]?.len).toBe(3);
  });
});

describe('ids', () => {
  it('formats ids and ranges with the client label', () => {
    expect(idText({ client: A, clock: 8 }, label)).toBe('A:8');
    expect(idText(null, label)).toBe('–');
    expect(rangeText(A, 27, 7, label)).toBe('A:27–33');
    expect(rangeText(B, 4, 1, label)).toBe('B:4');
    expect(printable('a\nb\u0001')).toBe('a\\nb\\u0001');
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
