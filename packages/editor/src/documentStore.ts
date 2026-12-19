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

/** Stored record; `deletedAt` marks a deletion whose content cleanup has not finished yet. */
type StoredMeta = DocumentMeta & { readonly deletedAt?: number };

type ChannelMessage =
  { readonly type: 'changed' } | { readonly type: 'deleted'; readonly id: string };

function toMeta({ id, title, createdAt, updatedAt }: StoredMeta): DocumentMeta {
  return { id, title, createdAt, updatedAt };
}

/**
 * Creates, lists, renames and deletes documents. Metadata lives in IndexedDB.
 *
 * Deleting first writes a tombstone, then removes the content and finally the tombstone, so a
 * crash or a failed removal is retried by {@link purgeDeleted} the next time the store opens.
 * Changes are announced to other tabs over a `BroadcastChannel`.
 */
export class DocumentStore {
  readonly engine: DocumentEngine;
  readonly #db: IDBDatabase;
  readonly #now: () => number;
  readonly #createId: () => string;
  readonly #listeners = new Set<() => void>();
  readonly #deletedListeners = new Set<(id: string) => void>();
  readonly #channel: BroadcastChannel | null;

  private constructor(db: IDBDatabase, name: string, options: DocumentStoreOptions) {
    this.#db = db;
    this.engine = options.engine;
    this.#now = options.now ?? Date.now;
    this.#createId = options.createId ?? createDocumentId;
    this.#channel =
      typeof BroadcastChannel === 'function' ? new BroadcastChannel(`${name}:documents`) : null;
    if (this.#channel) this.#channel.onmessage = (event) => this.#receive(event.data);
  }

  static async open(options: DocumentStoreOptions): Promise<DocumentStore> {
    const factory = options.factory ?? globalThis.indexedDB;
    if (!factory) throw new Error('IndexedDB is not available in this browser');
    const name = options.databaseName ?? DEFAULT_META_DATABASE;
    const db = await openDatabase(factory, name, META_VERSION, (database) => {
      if (!database.objectStoreNames.contains(DOCUMENTS)) {
        database.createObjectStore(DOCUMENTS, { keyPath: 'id' });
      }
    });
    const store = new DocumentStore(db, name, options);
    // Finish deletions interrupted earlier; failures stay tombstoned for the next start.
    void store.purgeDeleted();
    return store;
  }

  /** All documents, most recently updated first. */
  async list(): Promise<DocumentMeta[]> {
    const all = await this.#readAll();
    return all
      .filter((meta) => meta.deletedAt === undefined)
      .map(toMeta)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.title.localeCompare(b.title));
  }

  async get(id: string): Promise<DocumentMeta | undefined> {
    const tx = this.#db.transaction(DOCUMENTS, 'readonly');
    const meta = await requestToPromise<StoredMeta | undefined>(tx.objectStore(DOCUMENTS).get(id));
    return meta && meta.deletedAt === undefined ? toMeta(meta) : undefined;
  }

  async create(title = ''): Promise<DocumentMeta> {
    const meta = this.#newMeta(this.#createId(), title);
    await this.#write((store) => store.add(meta));
    return meta;
  }

  /**
   * Returns the document with this id, creating local metadata when the device does not know it
   * yet (for example when opening a shared link). Rejects while a deletion is being cleaned up.
   */
  async ensure(id: string, title = ''): Promise<DocumentMeta> {
    const tx = this.#db.transaction(DOCUMENTS, 'readwrite');
    const store = tx.objectStore(DOCUMENTS);
    const done = transactionDone(tx);
    let result: StoredMeta | undefined;
    let created = false;
    const read = store.get(id) as IDBRequest<StoredMeta | undefined>;
    read.onsuccess = () => {
      result = read.result;
      if (!result) {
        result = this.#newMeta(id, title);
        created = true;
        store.add(result);
      }
    };
    await done;
    if (!result) throw new Error(`Cannot open document: ${id}`);
    if (result.deletedAt !== undefined) throw new Error('This document is being deleted');
    if (created) this.#changed();
    return toMeta(result);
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
    await this.#update(id, (meta) => ({ ...meta, deletedAt: this.#now() }), { silent: true });
    this.#notifyDeleted(id);
    this.#post({ type: 'deleted', id });
    await this.#purge(id).catch(() => undefined);
  }

  /** Retries content cleanup for every tombstoned document. Resolves when all attempts ended. */
  async purgeDeleted(): Promise<void> {
    const all = await this.#readAll().catch(() => [] as StoredMeta[]);
    await Promise.all(
      all
        .filter((meta) => meta.deletedAt !== undefined)
        .map((meta) => this.#purge(meta.id).catch(() => undefined)),
    );
  }

  /** Subscribes to any change, in this tab or another one. Returns an unsubscribe function. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Called with the id of every document deleted in this tab or another one. */
  onDeleted(listener: (id: string) => void): () => void {
    this.#deletedListeners.add(listener);
    return () => {
      this.#deletedListeners.delete(listener);
    };
  }

  close(): void {
    this.#listeners.clear();
    this.#deletedListeners.clear();
    this.#channel?.close();
    this.#db.close();
  }

  #newMeta(id: string, title: string): StoredMeta {
    const now = this.#now();
    return { id, title: normalizeTitle(title), createdAt: now, updatedAt: now };
  }

  async #purge(id: string): Promise<void> {
    await this.engine.remove(id);
    const tx = this.#db.transaction(DOCUMENTS, 'readwrite');
    tx.objectStore(DOCUMENTS).delete(id);
    await transactionDone(tx);
  }

  async #readAll(): Promise<StoredMeta[]> {
    const tx = this.#db.transaction(DOCUMENTS, 'readonly');
    return requestToPromise<StoredMeta[]>(tx.objectStore(DOCUMENTS).getAll());
  }

  async #update(
    id: string,
    change: (meta: StoredMeta) => StoredMeta,
    { silent = false } = {},
  ): Promise<DocumentMeta> {
    const tx = this.#db.transaction(DOCUMENTS, 'readwrite');
    const store = tx.objectStore(DOCUMENTS);
    const done = transactionDone(tx);
    let next: StoredMeta | undefined;
    // Read and write inside the request callback so the transaction cannot auto-commit between them.
    const read = store.get(id) as IDBRequest<StoredMeta | undefined>;
    read.onsuccess = () => {
      if (!read.result || read.result.deletedAt !== undefined) {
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
    if (!silent) this.#changed();
    return toMeta(next);
  }

  async #write(operation: (store: IDBObjectStore) => void): Promise<void> {
    const tx = this.#db.transaction(DOCUMENTS, 'readwrite');
    operation(tx.objectStore(DOCUMENTS));
    await transactionDone(tx);
    this.#changed();
  }

  #changed(): void {
    this.#emit();
    this.#post({ type: 'changed' });
  }

  #notifyDeleted(id: string): void {
    for (const listener of this.#deletedListeners) listener(id);
    this.#emit();
  }

  #post(message: ChannelMessage): void {
    try {
      this.#channel?.postMessage(message);
    } catch {
      // Closed channel: other tabs refresh on their next read.
    }
  }

  #receive(data: unknown): void {
    if (typeof data !== 'object' || data === null) return;
    const message = data as Partial<{ type: string; id: unknown }>;
    if (message.type === 'deleted' && typeof message.id === 'string') {
      this.#notifyDeleted(message.id);
    } else if (message.type === 'changed') {
      this.#emit();
    }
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
