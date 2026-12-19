import type { DocumentEngine } from './document';
import { openDatabase, requestToPromise, transactionDone } from './idb';
import { normalizeTitle } from './title';

/** Metadata of one document, kept separately from its CRDT content. */
export interface DocumentMeta {
  readonly id: string;
  readonly title: string;
  /** Milliseconds since the epoch. */
  readonly createdAt: number;
  /** Milliseconds since the epoch; bumped on rename and on content changes. */
  readonly updatedAt: number;
}

export interface DocumentStoreOptions {
  /** Engine whose stored content is removed together with the metadata. */
  readonly engine: DocumentEngine;
  /** Metadata database name. */
  readonly databaseName?: string;
  /** IndexedDB factory; defaults to the global `indexedDB`. */
  readonly factory?: IDBFactory;
  readonly now?: () => number;
  readonly createId?: () => string;
}

export const DEFAULT_META_DATABASE = 'mergeline';
const META_VERSION = 1;
const DOCUMENTS = 'documents';

/** Creates, lists, renames and deletes documents. Metadata lives in IndexedDB. */
export class DocumentStore {
  readonly engine: DocumentEngine;
  readonly #db: IDBDatabase;
  readonly #now: () => number;
  readonly #createId: () => string;
  readonly #listeners = new Set<() => void>();

  private constructor(db: IDBDatabase, options: DocumentStoreOptions) {
    this.#db = db;
    this.engine = options.engine;
    this.#now = options.now ?? Date.now;
    this.#createId = options.createId ?? createDocumentId;
  }

  static async open(options: DocumentStoreOptions): Promise<DocumentStore> {
    const factory = options.factory ?? globalThis.indexedDB;
    if (!factory) throw new Error('IndexedDB is not available in this browser');
    const db = await openDatabase(
      factory,
      options.databaseName ?? DEFAULT_META_DATABASE,
      META_VERSION,
      (database) => {
        if (!database.objectStoreNames.contains(DOCUMENTS)) {
          database.createObjectStore(DOCUMENTS, { keyPath: 'id' });
        }
      },
    );
    return new DocumentStore(db, options);
  }

  /** All documents, most recently updated first. */
  async list(): Promise<DocumentMeta[]> {
    const tx = this.#db.transaction(DOCUMENTS, 'readonly');
    const all = await requestToPromise<DocumentMeta[]>(tx.objectStore(DOCUMENTS).getAll());
    return all.sort((a, b) => b.updatedAt - a.updatedAt || a.title.localeCompare(b.title));
  }

  async get(id: string): Promise<DocumentMeta | undefined> {
    const tx = this.#db.transaction(DOCUMENTS, 'readonly');
    return requestToPromise<DocumentMeta | undefined>(tx.objectStore(DOCUMENTS).get(id));
  }

  async create(title = ''): Promise<DocumentMeta> {
    const now = this.#now();
    const meta: DocumentMeta = {
      id: this.#createId(),
      title: normalizeTitle(title),
      createdAt: now,
      updatedAt: now,
    };
    await this.#write((store) => store.add(meta));
    return meta;
  }

  async rename(id: string, title: string): Promise<DocumentMeta> {
    return this.#update(id, (meta) => ({
      ...meta,
      title: normalizeTitle(title),
      updatedAt: this.#now(),
    }));
  }

  /** Marks a document as changed now. */
  async touch(id: string): Promise<DocumentMeta> {
    return this.#update(id, (meta) => ({ ...meta, updatedAt: this.#now() }));
  }

  /** Deletes the metadata and the stored content of a document. */
  async delete(id: string): Promise<void> {
    await this.#write((store) => store.delete(id));
    await this.engine.remove(id);
  }

  /** Subscribes to any change made through this store. Returns an unsubscribe function. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  close(): void {
    this.#listeners.clear();
    this.#db.close();
  }

  async #update(id: string, change: (meta: DocumentMeta) => DocumentMeta): Promise<DocumentMeta> {
    const tx = this.#db.transaction(DOCUMENTS, 'readwrite');
    const store = tx.objectStore(DOCUMENTS);
    const done = transactionDone(tx);
    let next: DocumentMeta | undefined;
    // Read and write inside the request callback so the transaction cannot auto-commit between them.
    const read = store.get(id) as IDBRequest<DocumentMeta | undefined>;
    read.onsuccess = () => {
      if (!read.result) {
        tx.abort();
        return;
      }
      next = change(read.result);
      store.put(next);
    };
    try {
      await done;
    } catch (error) {
      if (!next) throw new Error(`Unknown document: ${id}`, { cause: error });
      throw error;
    }
    if (!next) throw new Error(`Unknown document: ${id}`);
    this.#emit();
    return next;
  }

  async #write(operation: (store: IDBObjectStore) => void): Promise<void> {
    const tx = this.#db.transaction(DOCUMENTS, 'readwrite');
    operation(tx.objectStore(DOCUMENTS));
    await transactionDone(tx);
    this.#emit();
  }

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }
}

/** Random document id; uses `crypto.randomUUID` when the context allows it. */
export function createDocumentId(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID();
  const bytes = new Uint8Array(16);
  cryptoApi.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
