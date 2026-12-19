import { IDBFactory } from 'fake-indexeddb';
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { IndexedDbQueueStore, LEGACY_WRITER, purgeOutboundQueue } from './idb-queue.js';
import { MemoryQueueStore, type OutboundQueueStore } from './queue.js';

const bytes = (...values: number[]) => Uint8Array.from(values);

describe('IndexedDbQueueStore', () => {
  it('persists entries per document across instances', async () => {
    const indexedDB = new IDBFactory();
    const a = new IndexedDbQueueStore('doc-a', { indexedDB });
    const b = new IndexedDbQueueStore('doc-b', { indexedDB });
    await a.append({ writer: 'w', id: 1, update: bytes(1) });
    await a.append({ writer: 'w', id: 2, update: bytes(2, 2) });
    await b.append({ writer: 'w', id: 1, update: bytes(9) });
    await a.close();

    const reopened = new IndexedDbQueueStore('doc-a', { indexedDB });
    expect(await reopened.load()).toEqual([
      { writer: 'w', id: 1, update: bytes(1) },
      { writer: 'w', id: 2, update: bytes(2, 2) },
    ]);
    expect(await b.load()).toEqual([{ writer: 'w', id: 1, update: bytes(9) }]);
    await reopened.close();
    await b.close();
  });

  it('migrates rows from the version 1 schema', async () => {
    const indexedDB = new IDBFactory();
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('mergeline-sync', 1);
      open.onupgradeneeded = () => {
        const store = open.result.createObjectStore('outbound', { keyPath: ['docId', 'id'] });
        store.put({ docId: 'doc', id: 1, update: bytes(1) });
        store.put({ docId: 'other', id: 1, update: bytes(2) });
      };
      open.onsuccess = () => {
        open.result.close();
        resolve();
      };
      open.onerror = () => reject(open.error);
    });
    const store = new IndexedDbQueueStore('doc', { indexedDB });
    expect(await store.load()).toEqual([{ writer: LEGACY_WRITER, id: 1, update: bytes(1) }]);
    await store.append({ writer: 'tab', id: 1, update: bytes(3) });
    await store.remove([{ writer: LEGACY_WRITER, id: 1 }]);
    expect(await store.load()).toEqual([{ writer: 'tab', id: 1, update: bytes(3) }]);
    await store.close();
  });

  it('purges every writer of one document', async () => {
    const indexedDB = new IDBFactory();
    const store = new IndexedDbQueueStore('doc', { indexedDB });
    const other = new IndexedDbQueueStore('other', { indexedDB });
    await store.append({ writer: 'a', id: 1, update: bytes(1) });
    await store.append({ writer: 'b', id: 1, update: bytes(2) });
    await other.append({ writer: 'a', id: 1, update: bytes(3) });
    await purgeOutboundQueue('doc', { indexedDB });
    expect(await store.load()).toEqual([]);
    expect(await other.load()).toHaveLength(1);
    await store.close();
    await other.close();
  });

  it('uses the global indexedDB by default', async () => {
    const store = new IndexedDbQueueStore('global-doc');
    await store.append({ writer: 'w', id: 7, update: bytes(7) });
    expect(await store.load()).toEqual([{ writer: 'w', id: 7, update: bytes(7) }]);
    await store.close();
  });
});

describe.each<[string, () => OutboundQueueStore]>([
  ['memory', () => new MemoryQueueStore()],
  ['IndexedDB', () => new IndexedDbQueueStore('doc', { indexedDB: new IDBFactory() })],
])('%s queue store', (_name, create) => {
  it('keeps writers apart: equal ids never collide', async () => {
    const store = create();
    // Two tabs both start counting at 1.
    await store.append({ writer: 'tab-a', id: 1, update: bytes(1) });
    await store.append({ writer: 'tab-b', id: 1, update: bytes(2) });
    await store.remove([{ writer: 'tab-a', id: 1 }]);
    expect(await store.load()).toEqual([{ writer: 'tab-b', id: 1, update: bytes(2) }]);
    await store.close();
  });

  it('applies unawaited writes in order and replaces entries atomically', async () => {
    const store = create();
    await Promise.all(
      [1, 2, 3, 4].map((id) => store.append({ writer: 'w', id, update: bytes(id) })),
    );
    await store.remove([
      { writer: 'w', id: 1 },
      { writer: 'w', id: 3 },
      { writer: 'other', id: 2 },
    ]);
    expect((await store.load()).map((entry) => entry.id)).toEqual([2, 4]);
    await store.replace(
      [
        { writer: 'w', id: 2 },
        { writer: 'w', id: 4 },
      ],
      { writer: 'w', id: 5, update: bytes(2, 4) },
    );
    expect(await store.load()).toEqual([{ writer: 'w', id: 5, update: bytes(2, 4) }]);
    await store.close();
  });
});
