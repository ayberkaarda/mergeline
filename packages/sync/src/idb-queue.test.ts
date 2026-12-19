import { IDBFactory } from 'fake-indexeddb';
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { IndexedDbQueueStore } from './idb-queue.js';

const bytes = (...values: number[]) => Uint8Array.from(values);

describe('IndexedDbQueueStore', () => {
  it('persists entries per document across instances', async () => {
    const indexedDB = new IDBFactory();
    const a = new IndexedDbQueueStore('doc-a', { indexedDB });
    const b = new IndexedDbQueueStore('doc-b', { indexedDB });
    await a.append({ id: 1, update: bytes(1) });
    await a.append({ id: 2, update: bytes(2, 2) });
    await b.append({ id: 1, update: bytes(9) });
    await a.close();

    const reopened = new IndexedDbQueueStore('doc-a', { indexedDB });
    expect(await reopened.load()).toEqual([
      { id: 1, update: bytes(1) },
      { id: 2, update: bytes(2, 2) },
    ]);
    expect(await b.load()).toEqual([{ id: 1, update: bytes(9) }]);
    await reopened.close();
    await b.close();
  });

  it('removes acknowledged entries and replaces the queue atomically', async () => {
    const store = new IndexedDbQueueStore('doc', { indexedDB: new IDBFactory() });
    // Issued without awaiting, as the provider may: they must apply in call order.
    const writes = [1, 2, 3, 4].map((id) => store.append({ id, update: bytes(id) }));
    await Promise.all(writes);
    await store.removeThrough(2);
    expect((await store.load()).map((entry) => entry.id)).toEqual([3, 4]);
    await store.replaceAll([{ id: 4, update: bytes(3, 4) }]);
    expect(await store.load()).toEqual([{ id: 4, update: bytes(3, 4) }]);
    await store.close();
  });

  it('uses the global indexedDB by default', async () => {
    const store = new IndexedDbQueueStore('global-doc');
    await store.append({ id: 7, update: bytes(7) });
    expect(await store.load()).toEqual([{ id: 7, update: bytes(7) }]);
    await store.close();
  });
});
