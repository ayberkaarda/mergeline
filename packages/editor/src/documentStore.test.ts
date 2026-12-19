import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { DocumentEngine } from './document';
import { DocumentStore, createDocumentId } from './documentStore';
import { UNTITLED } from './title';
import { CONTENT_FIELD, YjsDocument, yjsEngine } from './yjsDocument';

let dbCounter = 0;

function createClock(start = 1_000) {
  let time = start;
  return () => (time += 10);
}

describe('DocumentStore', () => {
  let databaseName: string;
  let store: DocumentStore;

  beforeEach(async () => {
    databaseName = `meta-test-${++dbCounter}`;
    store = await DocumentStore.open({ engine: yjsEngine, databaseName, now: createClock() });
  });

  afterEach(() => {
    store.close();
  });

  it('creates documents with a normalized title', async () => {
    const untitled = await store.create();
    const named = await store.create('  Weekly   plan ');

    expect(untitled.title).toBe(UNTITLED);
    expect(named.title).toBe('Weekly plan');
    expect(named.id).not.toBe(untitled.id);
    expect(named.createdAt).toBe(named.updatedAt);
  });

  it('lists the most recently updated document first', async () => {
    const first = await store.create('First');
    const second = await store.create('Second');
    expect((await store.list()).map((d) => d.id)).toEqual([second.id, first.id]);

    await store.touch(first.id);
    expect((await store.list()).map((d) => d.id)).toEqual([first.id, second.id]);
  });

  it('renames a document and bumps its update time', async () => {
    const meta = await store.create('Draft');
    const renamed = await store.rename(meta.id, '  Final  ');

    expect(renamed.title).toBe('Final');
    expect(renamed.updatedAt).toBeGreaterThan(meta.updatedAt);
    expect(await store.get(meta.id)).toEqual(renamed);
  });

  it('rejects renaming a missing document', async () => {
    await expect(store.rename('missing', 'x')).rejects.toThrow('Unknown document: missing');
  });

  it('deletes metadata and stored content', async () => {
    const meta = await store.create('Doomed');
    const doc = new YjsDocument(meta.id);
    await doc.whenLoaded;
    doc.ydoc.getXmlFragment(CONTENT_FIELD).insert(0, [new Y.XmlText('gone')]);
    await doc.destroy();

    await store.delete(meta.id);

    expect(await store.get(meta.id)).toBeUndefined();
    expect(await store.list()).toEqual([]);
    const reopened = new YjsDocument(meta.id);
    await reopened.whenLoaded;
    expect(reopened.toPlainText()).toBe('');
    await reopened.destroy();
  });

  it('keeps metadata across store instances', async () => {
    const meta = await store.create('Persistent');
    await store.rename(meta.id, 'Persistent, renamed');
    store.close();

    store = await DocumentStore.open({ engine: yjsEngine, databaseName });
    const [reloaded] = await store.list();
    expect(reloaded?.title).toBe('Persistent, renamed');
    expect(reloaded?.id).toBe(meta.id);
  });

  it('notifies subscribers about changes', async () => {
    let calls = 0;
    const unsubscribe = store.subscribe(() => calls++);
    const meta = await store.create();
    await store.rename(meta.id, 'Renamed');
    unsubscribe();
    await store.delete(meta.id);
    expect(calls).toBe(2);
  });
});

describe('DocumentStore deletion and joining', () => {
  it('keeps a tombstone when content removal fails and retries on the next open', async () => {
    const databaseName = `meta-test-${++dbCounter}`;
    let failures = 1;
    const removed: string[] = [];
    const engine: DocumentEngine = {
      open: yjsEngine.open,
      remove: async (id) => {
        if (failures-- > 0) throw new Error('blocked');
        removed.push(id);
        await yjsEngine.remove(id);
      },
    };
    let store = await DocumentStore.open({ engine, databaseName });
    const meta = await store.create('Doomed');

    await store.delete(meta.id);
    expect(await store.get(meta.id)).toBeUndefined();
    expect(await store.list()).toEqual([]);
    await expect(store.ensure(meta.id)).rejects.toThrow('being deleted');
    await expect(store.rename(meta.id, 'x')).rejects.toThrow('Unknown document');
    store.close();

    store = await DocumentStore.open({ engine, databaseName });
    await store.purgeDeleted();
    expect(removed).toContain(meta.id);
    const rejoined = await store.ensure(meta.id);
    expect(rejoined.title).toBe(UNTITLED);
    store.close();
  });

  it('creates local metadata when joining an unknown id and reuses known ones', async () => {
    const store = await DocumentStore.open({
      engine: yjsEngine,
      databaseName: `meta-test-${++dbCounter}`,
    });
    const joined = await store.ensure('shared-123');
    expect(joined.id).toBe('shared-123');
    await store.rename(joined.id, 'Shared');
    expect((await store.ensure('shared-123')).title).toBe('Shared');
    expect((await store.list()).map((d) => d.id)).toEqual(['shared-123']);
    store.close();
  });

  it('tells other tabs about changes and deletions', async () => {
    const databaseName = `meta-test-${++dbCounter}`;
    const tabA = await DocumentStore.open({ engine: yjsEngine, databaseName });
    const tabB = await DocumentStore.open({ engine: yjsEngine, databaseName });
    let changes = 0;
    const deleted: string[] = [];
    tabB.subscribe(() => changes++);
    tabB.onDeleted((id) => deleted.push(id));

    const meta = await tabA.create('Shared');
    await vi.waitFor(() => expect(changes).toBeGreaterThan(0));
    await tabA.delete(meta.id);
    await vi.waitFor(() => expect(deleted).toEqual([meta.id]));

    tabA.close();
    tabB.close();
  });
});

describe('createDocumentId', () => {
  it('produces unique ids', () => {
    const ids = new Set(Array.from({ length: 100 }, () => createDocumentId()));
    expect(ids.size).toBe(100);
  });
});
