import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { SaveState } from './document';
import { CONTENT_FIELD, YjsDocument } from './yjsDocument';

let counter = 0;
const nextId = () => `doc-${++counter}`;

function paragraph(text: string, name = 'paragraph'): Y.XmlElement {
  const element = new Y.XmlElement(name);
  element.insert(0, [new Y.XmlText(text)]);
  return element;
}

describe('YjsDocument', () => {
  it('starts loading and becomes saved once local state is read', async () => {
    const doc = new YjsDocument(nextId());
    expect(doc.saveState).toBe('loading');
    await doc.whenLoaded;
    expect(doc.saveState).toBe('saved');
    await doc.destroy();
  });

  it('reports saving until the update is committed, then saved', async () => {
    const doc = new YjsDocument(nextId());
    await doc.whenLoaded;
    const states: SaveState[] = [];
    doc.onSaveStateChange((state) => states.push(state));

    doc.ydoc.getXmlFragment(CONTENT_FIELD).insert(0, [paragraph('hello')]);
    expect(doc.saveState).toBe('saving');

    await doc.flush();
    await Promise.resolve();
    expect(doc.saveState).toBe('saved');
    expect(states).toEqual(['saving', 'saved']);
    await doc.destroy();
  });

  it('round-trips content through IndexedDB', async () => {
    const id = nextId();
    const doc = new YjsDocument(id);
    await doc.whenLoaded;
    const fragment = doc.ydoc.getXmlFragment(CONTENT_FIELD);
    fragment.insert(0, [paragraph('Title', 'heading'), paragraph('First line')]);
    fragment.insert(2, [paragraph('Second line')]);
    const before = Y.encodeStateAsUpdate(doc.ydoc);
    await doc.flush();
    await doc.destroy();

    const reopened = new YjsDocument(id);
    await reopened.whenLoaded;
    expect(reopened.toPlainText()).toBe('Title\nFirst line\nSecond line');
    expect(Y.encodeStateVector(reopened.ydoc)).toEqual(Y.encodeStateVector(applied(before)));
    await reopened.destroy();
  });

  it('persists edits made before the stored state finished loading', async () => {
    const id = nextId();
    const doc = new YjsDocument(id);
    doc.ydoc.getXmlFragment(CONTENT_FIELD).insert(0, [paragraph('early')]);
    await doc.whenLoaded;
    await doc.flush();
    await doc.destroy();

    const reopened = new YjsDocument(id);
    await reopened.whenLoaded;
    expect(reopened.toPlainText()).toBe('early');
    await reopened.destroy();
  });

  it('renders nested lists as one line per item', async () => {
    const doc = new YjsDocument(nextId());
    await doc.whenLoaded;
    const list = new Y.XmlElement('bulletList');
    const item = (text: string) => {
      const li = new Y.XmlElement('listItem');
      li.insert(0, [paragraph(text)]);
      return li;
    };
    list.insert(0, [item('one'), item('two')]);
    doc.ydoc.getXmlFragment(CONTENT_FIELD).insert(0, [list]);
    expect(doc.toPlainText()).toBe('one\ntwo');
    await doc.destroy();
  });
});

function applied(update: Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  return doc;
}
