import type { OutboundQueueStore, QueuedUpdate, QueueKey } from './queue.js';

const STORE = 'outbound';

interface Row {
  docId: string;
  writer: string;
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
 * reach the relay. Rows are keyed by `[docId, writer, id]`: every tab writes under its own writer
 * id, so two tabs never overwrite or acknowledge each other's entries by accident.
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
    const range = IDBKeyRange.bound([this.#docId], [this.#docId, []]);
    const rows = await request<Row[]>(tx.objectStore(STORE).getAll(range));
    return rows.map(({ writer, id, update }) => ({ writer, id, update: new Uint8Array(update) }));
  }

  async append(entry: QueuedUpdate): Promise<void> {
    await this.#write((store) => store.put(this.#row(entry)));
  }

  async remove(keys: readonly QueueKey[]): Promise<void> {
    if (keys.length === 0) return;
    await this.#write((store) => {
      for (const key of keys) store.delete([this.#docId, key.writer, key.id]);
    });
  }

  async replace(keys: readonly QueueKey[], entry: QueuedUpdate): Promise<void> {
    await this.#write((store) => {
      for (const key of keys) store.delete([this.#docId, key.writer, key.id]);
      store.put(this.#row(entry));
    });
  }

  async close(): Promise<void> {
    (await this.#db).close();
  }

  #row({ writer, id, update }: QueuedUpdate): Row {
    return { docId: this.#docId, writer, id, update };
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
    open.result.createObjectStore(STORE, { keyPath: ['docId', 'writer', 'id'] });
  };
  return request(open);
}

function request<T>(req: IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result as T);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}
