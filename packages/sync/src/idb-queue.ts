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

/** Writer id given to rows from the first schema, which had no writer. */
export const LEGACY_WRITER = 'legacy';

/**
 * Version 1 keyed rows by `[docId, id]`; version 2 adds the writer. The upgrade copies version 1
 * rows into the new store under {@link LEGACY_WRITER}, inside the upgrade transaction, so it is
 * atomic: either every row moves or the database stays at version 1.
 */
function openDatabase(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  const open = factory.open(name, 2);
  open.onupgradeneeded = (event) => {
    const db = open.result;
    const create = () => db.createObjectStore(STORE, { keyPath: ['docId', 'writer', 'id'] });
    if (event.oldVersion < 1) {
      create();
      return;
    }
    if (event.oldVersion === 1) {
      const legacy = open.transaction!.objectStore(STORE);
      const read = legacy.getAll();
      read.onsuccess = () => {
        const rows = read.result as Array<{ docId: string; id: number; update: Uint8Array }>;
        db.deleteObjectStore(STORE);
        const store = create();
        for (const row of rows) store.put({ ...row, writer: LEGACY_WRITER } satisfies Row);
      };
    }
  };
  return request(open);
}

/**
 * Deletes every queued update of a document, for every writer. Call it when the document is
 * deleted on this device, so a later document with the same id cannot resurrect old edits.
 */
export async function purgeOutboundQueue(
  docId: string,
  options: IndexedDbQueueStoreOptions = {},
): Promise<void> {
  const factory = options.indexedDB ?? globalThis.indexedDB;
  const db = await openDatabase(factory, options.dbName ?? 'mergeline-sync');
  try {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(IDBKeyRange.bound([docId], [docId, []]));
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
  } finally {
    db.close();
  }
}

function request<T>(req: IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result as T);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}
