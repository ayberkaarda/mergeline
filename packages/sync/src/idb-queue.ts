import type { OutboundQueueStore, QueuedUpdate } from './queue.js';

const STORE = 'outbound';

interface Row {
  docId: string;
  id: number;
  update: Uint8Array;
}

export interface IndexedDbQueueStoreOptions {
  /** Database name; one database holds the queues of every document. */
  dbName?: string;
  /** Defaults to the global `indexedDB`. */
  indexedDB?: IDBFactory;
}

/**
 * Outbound queue persisted in IndexedDB, so edits made offline survive a reload even before they
 * reach the relay. Rows are keyed by `[docId, id]`.
 */
export class IndexedDbQueueStore implements OutboundQueueStore {
  readonly #docId: string;
  readonly #db: Promise<IDBDatabase>;

  constructor(docId: string, options: IndexedDbQueueStoreOptions = {}) {
    this.#docId = docId;
    const factory = options.indexedDB ?? globalThis.indexedDB;
    this.#db = openDatabase(factory, options.dbName ?? 'mergeline-sync');
  }

  async load(): Promise<QueuedUpdate[]> {
    const db = await this.#db;
    const tx = db.transaction(STORE, 'readonly');
    const rows = await request<Row[]>(tx.objectStore(STORE).getAll(this.#range()));
    return rows.map(({ id, update }) => ({ id, update: new Uint8Array(update) }));
  }

  async append({ id, update }: QueuedUpdate): Promise<void> {
    await this.#write((store) => store.put({ docId: this.#docId, id, update } satisfies Row));
  }

  async removeThrough(id: number): Promise<void> {
    await this.#write((store) =>
      store.delete(IDBKeyRange.bound([this.#docId, -Infinity], [this.#docId, id])),
    );
  }

  async replaceAll(entries: QueuedUpdate[]): Promise<void> {
    await this.#write((store) => {
      store.delete(this.#range());
      for (const { id, update } of entries) {
        store.put({ docId: this.#docId, id, update } satisfies Row);
      }
    });
  }

  async close(): Promise<void> {
    (await this.#db).close();
  }

  #range(): IDBKeyRange {
    return IDBKeyRange.bound([this.#docId, -Infinity], [this.#docId, Infinity]);
  }

  async #write(work: (store: IDBObjectStore) => void): Promise<void> {
    const db = await this.#db;
    const tx = db.transaction(STORE, 'readwrite');
    work(tx.objectStore(STORE));
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
  }
}

function openDatabase(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  const open = factory.open(name, 1);
  open.onupgradeneeded = () => {
    open.result.createObjectStore(STORE, { keyPath: ['docId', 'id'] });
  };
  return request(open);
}

function request<T>(req: IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result as T);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}
