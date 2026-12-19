import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  deficits,
  deleteDelta,
  deleteRanges,
  gapSize,
  rangesCover,
  unionVector,
  vectorDelta,
} from './clocks';
import { decisiveTie, findTies } from './decisive';
import { clip, head, idText, printable, rangeText } from './ids';
import { countTextItems, indexItems, itemAt, walkItems } from './items';
import {
  type DecodedOp,
  decodeOps,
  extendRun,
  OP_PREVIEW_CHARS,
  OpLog,
  type OpRecord,
  storedText,
  transactionOps,
} from './oplog';
import { RingBuffer } from './ring';

/** The editor's content: an XML fragment of blocks, each holding one text node. */
const root = (doc: Y.Doc) => doc.getXmlFragment('content');

function block(name: string, text: string): Y.XmlElement {
  const element = new Y.XmlElement(name);
  element.insert(0, [new Y.XmlText(text)]);
  return element;
}

type Block = { kind: 'paragraph'; text: string } | { kind: 'bullets'; items: string[] };

function writeBlocks(doc: Y.Doc, blocks: readonly Block[]) {
  root(doc).insert(
    0,
    blocks.map((each) => {
      if (each.kind === 'paragraph') return block('paragraph', each.text);
      const list = new Y.XmlElement('bulletList');
      list.insert(
        0,
        each.items.map((text) => {
          const item = new Y.XmlElement('listItem');
          item.insert(0, [block('paragraph', text)]);
          return item;
        }),
      );
      return list;
    }),
  );
}

function textNodes(doc: Y.Doc): Y.XmlText[] {
  const nodes: Y.XmlText[] = [];
  const visit = (type: Y.XmlFragment | Y.XmlElement) => {
    for (const child of type.toArray()) {
      if (child instanceof Y.XmlText) nodes.push(child);
      else if (child instanceof Y.XmlElement) visit(child);
    }
  };
  visit(root(doc));
  return nodes;
}

const plain = (text: Y.XmlText) => text.toString();

function locate(doc: Y.Doc, needle: string, edge: 'start' | 'end') {
  for (const text of textNodes(doc)) {
    const at = plain(text).indexOf(needle);
    if (at >= 0) return { text, index: edge === 'start' ? at : at + needle.length };
  }
  throw new Error(`Text not found: ${needle}`);
}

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

/** The text items the Items tab shows, in document order. */
const shown = (doc: Y.Doc) => walkItems(root(doc)).blocks.flatMap((each) => each.items);

describe('item walker', () => {
  it('lists the items of each text node in document order, tombstones included', () => {
    const { a, b } = sameSentence();
    expect(paragraph(a)).toBe('Ship the signed tested release Friday.');
    const walk = walkItems(root(a));
    expect(walk.blocks).toHaveLength(1);
    const block = walk.blocks[0];
    expect(block?.path).toEqual(['paragraph']);
    const texts = block?.items.map((item) => item.content);
    expect(texts).toEqual(['Ship the ', 'signed ', 'tested ', 'release ', 'on ', 'Friday.']);
    const tomb = block?.items.find((item) => item.deleted);
    expect(tomb).toMatchObject({ content: 'on ', client: A, length: 3 });
    // Both replicas hold the same list.
    const strip = (doc: Y.Doc) =>
      walkItems(root(doc)).items.map(({ client, clock, length, deleted }) => ({
        client,
        clock,
        length,
        deleted,
      }));
    expect(strip(b)).toEqual(strip(a));
  });

  it('records the left and right origins of every run', () => {
    const { a } = sameSentence();
    const items = walkItems(root(a)).blocks[0]?.items ?? [];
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
    const items = walkItems(root(doc)).blocks[0]?.items ?? [];
    const gone = items.find((item) => item.deleted);
    expect(gone).toMatchObject({ content: null, contentKind: 'collected', length: 5 });
  });

  it('walks into deleted elements and marks their text as deleted', () => {
    const a = replica(A);
    writeBlocks(a, [{ kind: 'bullets', items: ['first', 'second'] }]);
    const list = a.getXmlFragment('content').get(0) as Y.XmlElement;
    list.delete(1, 1);
    const walk = walkItems(root(a));
    expect(walk.blocks.map((block) => [block.path.join('>'), block.deleted])).toEqual([
      ['bulletList>listItem>paragraph', false],
      ['bulletList>listItem>paragraph', true],
    ]);
    expect(walk.blocks[1]?.items[0]?.content).toBe('second');
  });

  it('counts the text items without building the list', () => {
    const { a } = sameSentence();
    writeBlocks(a, [{ kind: 'bullets', items: ['one', 'two'] }]);
    expect(countTextItems(root(a))).toBe(shown(a).length);
  });

  it('finds the item that holds a unit through the index', () => {
    const { a } = sameSentence();
    const items = walkItems(root(a)).items;
    const index = indexItems(items);
    expect(itemAt(index, { client: B, clock: 3 })?.content).toBe('tested ');
    expect(itemAt(index, { client: B, clock: 7 })).toBeUndefined();
    expect(itemAt(index, { client: 999, clock: 0 })).toBeUndefined();
  });
});

describe('decisive item', () => {
  it('finds the tie of the same-sentence scenario and the client-id rule that ordered it', () => {
    const { a, b } = sameSentence();
    for (const doc of [a, b]) {
      const ties = findTies(walkItems(root(doc)).items);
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
        const tie = decisiveTie(findTies(walkItems(root(doc)).items));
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
    const ties = findTies(walkItems(root(docs[0] as Y.Doc)).items);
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
    expect(findTies(walkItems(root(a)).items)).toEqual([]);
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
    expect(findTies(walkItems(root(a)).items)).toEqual([]);
  });

  it('names only the first units as competing when a run grew after the other side arrived', () => {
    const { a, b } = sameSentence();
    // B has seen "signed " now and types on right after its own run, in front of "release".
    const spot = locate(b, 'release', 'start');
    for (const [offset, char] of [...'now '].entries()) spot.text.insert(spot.index + offset, char);
    sync(a, b);
    expect(paragraph(a)).toBe('Ship the signed tested now release Friday.');
    const tie = decisiveTie(findTies(shown(a)));
    // Yjs merged the new units into B's run: only its first unit has the competing origins.
    expect(tie?.right).toMatchObject({ client: B, clock: 0, length: 11, content: 'tested now ' });
    expect(tie?.left).toMatchObject({ client: A, content: 'signed ' });
  });

  it('looks for ties only among the items it is given', () => {
    const a = replica(A);
    const b = replica(B);
    writeBlocks(a, [{ kind: 'paragraph', text: 'first' }]);
    sync(a, b);
    // Both add a paragraph at the end without seeing each other: the elements compete.
    root(a).insert(1, [block('paragraph', 'from a')]);
    root(b).insert(1, [block('paragraph', 'from b')]);
    sync(a, b);
    expect(findTies(walkItems(root(a)).items)).toHaveLength(1);
    expect(findTies(shown(a))).toEqual([]);
  });

  it('prefers a visible tie over one between tombstones', () => {
    const { a } = sameSentence();
    const ties = findTies(walkItems(root(a)).items);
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

  it('slices stored text by clock before escaping it', () => {
    const doc = replica(A);
    const text = doc.getText('t');
    text.insert(0, 'a\tb\nc');
    expect(storedText(doc, A, 0, 3)).toBe('a\\tb');
    expect(storedText(doc, A, 1, 3)).toBe('\\tb\\n');
    expect(storedText(doc, A, 4, 1)).toBe('c');
  });

  it('lists only what a transaction changed, not a replayed delete set', () => {
    const relay = new Y.Doc();
    const a = replica(A);
    const b = replica(B);
    a.getText('t').insert(0, 'abcdef');
    sync(a, b);
    Y.applyUpdate(relay, Y.encodeStateAsUpdate(a));
    // B deletes "b" and the relay gets it; A receives it, then deletes "e" while offline.
    const before = Y.encodeStateVector(relay);
    b.getText('t').delete(1, 1);
    Y.applyUpdate(relay, Y.encodeStateAsUpdate(b, before));
    sync(a, b);
    a.getText('t').delete(3, 1);
    // A reconnects and sends everything the relay might lack: its whole delete set.
    const replay = Y.encodeStateAsUpdate(a, Y.encodeStateVector(relay));
    expect(decodeOps(replay).filter((op) => op.kind === 'del')).toHaveLength(2);
    const ops: DecodedOp[] = [];
    const collect = (transaction: Y.Transaction) => ops.push(...transactionOps(transaction));
    relay.on('afterTransaction', collect);
    Y.applyUpdate(relay, replay);
    relay.off('afterTransaction', collect);
    // Only "e" is new to the relay, and its text is read before the relay collects it.
    expect(ops).toEqual([
      expect.objectContaining({ kind: 'del', clock: 4, length: 1, content: 'e' }),
    ]);
  });

  it('lists the structs a transaction added with their origins', () => {
    const doc = replica(A);
    doc.getText('t').insert(0, 'xy');
    const ops: DecodedOp[] = [];
    const collect = (transaction: Y.Transaction) => ops.push(...transactionOps(transaction));
    doc.on('afterTransaction', collect);
    doc.getText('t').insert(1, 'ab');
    doc.off('afterTransaction', collect);
    expect(ops).toEqual([
      expect.objectContaining({
        kind: 'ins',
        clock: 2,
        length: 2,
        content: 'ab',
        origin: { client: A, clock: 0 },
        rightOrigin: { client: A, clock: 1 },
      }),
    ]);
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

  it('keeps the full clock range of a long run but only the start of its text', () => {
    const doc = replica(A);
    const text = doc.getText('t');
    const log = new OpLog(500);
    doc.on('update', (update: Uint8Array) => {
      for (const op of decodeOps(update, doc)) log.add({ ...base, ...op });
    });
    const typed = 'x'.repeat(OP_PREVIEW_CHARS - 1) + '😀' + 'tail';
    let at = 0;
    for (const char of typed) {
      text.insert(at, char);
      at += char.length;
    }
    const [row] = log.rows();
    expect(log.rows()).toHaveLength(1);
    expect(row?.length).toBe(typed.length);
    // The emoji would end past the cap: the preview stops before it rather than split it.
    expect(row?.content).toBe('x'.repeat(OP_PREVIEW_CHARS - 1));
    expect(row?.clipped).toBe(true);
    text.insert(typed.length, 'z');
    expect(log.rows()[0]?.content).toBe('x'.repeat(OP_PREVIEW_CHARS - 1));
    expect(log.rows()[0]?.length).toBe(typed.length + 1);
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

  it('tells delete sets apart when the state vectors are equal', () => {
    const a = replica(A);
    const b = replica(B);
    a.getText('t').insert(0, 'abcdef');
    sync(a, b);
    // An offline deletion moves no clock.
    a.getText('t').delete(1, 2);
    b.getText('t').delete(2, 2);
    expect(
      vectorDelta(
        new Map(Y.decodeStateVector(Y.encodeStateVector(a))),
        new Map(Y.decodeStateVector(Y.encodeStateVector(b))),
      ),
    ).toEqual({ lacks: [], extra: [] });
    const delta = deleteDelta(deleteRanges(a), deleteRanges(b));
    expect(delta.lacks).toEqual([{ client: A, from: 1, to: 2 }]);
    expect(delta.extra).toEqual([{ client: A, from: 3, to: 4 }]);
    sync(a, b);
    expect(deleteDelta(deleteRanges(a), deleteRanges(b))).toEqual({ lacks: [], extra: [] });
  });

  it('checks whether merged delete ranges cover a run', () => {
    const ranges = new Map([
      [
        A,
        [
          { clock: 2, len: 3 },
          { clock: 9, len: 1 },
        ],
      ],
    ]);
    expect(rangesCover(ranges, A, 2, 3)).toBe(true);
    expect(rangesCover(ranges, A, 3, 1)).toBe(true);
    expect(rangesCover(ranges, A, 4, 2)).toBe(false);
    expect(rangesCover(ranges, A, 9, 1)).toBe(true);
    expect(rangesCover(ranges, A, 0, 1)).toBe(false);
    expect(rangesCover(ranges, B, 2, 1)).toBe(false);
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

  it('clips at code point boundaries', () => {
    expect(clip('ab😀cd', 4)).toBe('ab…');
    expect(clip('abc😀', 5)).toBe('abc😀');
    expect(clip('abc😀', 4)).toBe('abc…');
    expect(clip('abcdef', 4)).toBe('abc…');
    expect(head('a😀', 2)).toBe('a');
    expect(head('a😀', 3)).toBe('a😀');
  });
});
