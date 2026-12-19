import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { SaveState } from './document';
import { CONTENT_FIELD, YjsDocument, contentDatabaseName } from './yjsDocument';

let counter = 0;
const nextId = () => `doc-${++counter}`;

function paragraph(text: string, name = 'paragraph'): Y.XmlElement {
  const element = new Y.XmlElement(name);
  element.insert(0, [new Y.XmlText(text)]);
  return element;
}

afterEach(() => {
  vi.restoreAllMocks();
});

function failNextWrite(): void {
  vi.spyOn(globalThis.IDBObjectStore.prototype, 'add').mockImplementationOnce(() => {
    throw new DOMException('Quota exceeded', 'QuotaExceededError');
  });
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

describe('YjsDocument failure handling', () => {
  it('reports a failed write and recovers by storing the full state', async () => {
    const id = nextId();
    const doc = new YjsDocument(id);
    await doc.whenLoaded;
    const fragment = doc.ydoc.getXmlFragment(CONTENT_FIELD);

    failNextWrite();
    fragment.insert(0, [paragraph('lost write')]);
    await expect(doc.flush()).rejects.toThrow('could not be saved');
    expect(doc.saveState).toBe('error');

    fragment.insert(1, [paragraph('next edit')]);
    await doc.flush();
    expect(doc.saveState).toBe('saved');
    await doc.destroy();

    const reopened = new YjsDocument(id);
    await reopened.whenLoaded;
    expect(reopened.toPlainText()).toBe('lost write\nnext edit');
    await reopened.destroy();
  });

  it('retrySave stores the full state without a new edit', async () => {
    const id = nextId();
    const doc = new YjsDocument(id);
    await doc.whenLoaded;
    failNextWrite();
    doc.ydoc.getXmlFragment(CONTENT_FIELD).insert(0, [paragraph('only edit')]);
    await expect(doc.flush()).rejects.toThrow();

    doc.retrySave();
    await doc.flush();
    expect(doc.saveState).toBe('saved');
    await doc.destroy();

    const reopened = new YjsDocument(id);
    await reopened.whenLoaded;
    expect(reopened.toPlainText()).toBe('only edit');
    await reopened.destroy();
  });

  it('rejects whenLoaded when local storage never answers', async () => {
    const stalled = { onsuccess: null, onerror: null, onupgradeneeded: null };
    vi.spyOn(globalThis.indexedDB, 'open').mockReturnValueOnce(
      stalled as unknown as IDBOpenDBRequest,
    );
    const doc = new YjsDocument(nextId(), { loadTimeoutMs: 20 });
    await expect(doc.whenLoaded).rejects.toThrow('Timed out');
    expect(doc.saveState).toBe('error');
    await doc.destroy();
  });
});

describe('YjsDocument replicas', () => {
  it('keeps replicas of the same document in separate databases', async () => {
    const id = nextId();
    expect(contentDatabaseName(id, 'a')).not.toBe(contentDatabaseName(id, 'b'));
    expect(() => contentDatabaseName(id, 'bad name')).toThrow('Invalid replica id');

    const a = new YjsDocument(id, { replicaId: 'a' });
    await a.whenLoaded;
    a.ydoc.getXmlFragment(CONTENT_FIELD).insert(0, [paragraph('only on a')]);
    await a.destroy();

    const b = new YjsDocument(id, { replicaId: 'b' });
    await b.whenLoaded;
    expect(b.toPlainText()).toBe('');
    await b.destroy();
  });
});

describe('YjsDocument plain text', () => {
  it('keeps hard breaks inside their paragraph', async () => {
    const doc = new YjsDocument(nextId());
    await doc.whenLoaded;
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText('line one'), new Y.XmlElement('hardBreak'), new Y.XmlText('two')]);
    doc.ydoc.getXmlFragment(CONTENT_FIELD).insert(0, [p, paragraph('next')]);
    expect(doc.toPlainText()).toBe('line one\ntwo\nnext');
    await doc.destroy();
  });
});

function applied(update: Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  return doc;
}
