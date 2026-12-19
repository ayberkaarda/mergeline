import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { textRunsSince } from './attribution';
import { MemoryDocument } from './memoryDocument';
import { CONTENT_FIELD } from './yjsDocument';

function docWith(clientID: number, text: string) {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  doc.getXmlFragment(CONTENT_FIELD).insert(0, [paragraph]);
  return doc;
}

const textOf = (doc: Y.Doc) =>
  (doc.getXmlFragment(CONTENT_FIELD).get(0) as Y.XmlElement).get(0) as Y.XmlText;

describe('textRunsSince', () => {
  it('returns nothing for text that predates the state vector', () => {
    const doc = docWith(1, 'Ship the release on Friday.');
    const since = Y.decodeStateVector(Y.encodeStateVector(doc));
    expect(textRunsSince(doc.getXmlFragment(CONTENT_FIELD), since)).toEqual([]);
  });

  it('marks text inserted later by each client, merged into runs', () => {
    const a = docWith(1, 'Ship the release on Friday.');
    const since = Y.decodeStateVector(Y.encodeStateVector(a));
    const b = new Y.Doc();
    b.clientID = 2;
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));

    textOf(a).insert(9, 'signed ');
    textOf(b).insert(9, 'tested ');
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));

    for (const doc of [a, b]) {
      const runs = textRunsSince(doc.getXmlFragment(CONTENT_FIELD), since);
      expect(runs.map(({ index, length, client }) => ({ index, length, client }))).toEqual([
        { index: 9, length: 7, client: 1 },
        { index: 16, length: 7, client: 2 },
      ]);
      expect(textOf(doc).toString()).toBe('Ship the signed tested release on Friday.');
    }
  });

  it('skips deleted text and keeps offsets of what follows', () => {
    const doc = docWith(1, 'abc');
    const since = Y.decodeStateVector(Y.encodeStateVector(doc));
    textOf(doc).insert(3, 'XYZ');
    textOf(doc).delete(0, 2);
    const runs = textRunsSince(doc.getXmlFragment(CONTENT_FIELD), since);
    expect(runs.map(({ index, length }) => ({ index, length }))).toEqual([{ index: 1, length: 3 }]);
  });
});

describe('MemoryDocument', () => {
  it('is loaded and saved from the start and renders plain text', async () => {
    const ydoc = docWith(7, 'Hello');
    const doc = new MemoryDocument('lab', ydoc);
    await doc.whenLoaded;
    await doc.flush();
    expect(doc.saveState).toBe('saved');
    expect(doc.toPlainText()).toBe('Hello');
    expect(doc.editorBinding()).toHaveLength(1);
    await doc.destroy();
    // The Yjs document belongs to the caller and stays usable.
    textOf(ydoc).insert(5, '!');
    expect(doc.toPlainText()).toBe('Hello!');
  });
});
