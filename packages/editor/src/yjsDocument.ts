import type { AnyExtension } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { IndexeddbPersistence, PREFERRED_TRIM_SIZE, clearDocument, storeState } from 'y-indexeddb';
import * as Y from 'yjs';
import type { CollaborativeDocument, DocumentEngine, SaveState } from './document';
import { transactionDone } from './idb';

/** Name of the shared XML fragment that holds the editor content. */
export const CONTENT_FIELD = 'content';

/** Replica used by the app; the lab runs several replicas of one document side by side. */
export const DEFAULT_REPLICA_ID = 'local';

const UPDATES_STORE = 'updates';
const REPLICA_ID = /^[A-Za-z0-9_-]{1,32}$/;
/** Delay before many small stored updates are merged into one. */
const COMPACT_DELAY_MS = 1000;
/** Give up on reading local state after this long instead of showing "Loading" forever. */
export const DEFAULT_LOAD_TIMEOUT_MS = 15_000;

/** IndexedDB database name used for the content of a document on one replica. */
export function contentDatabaseName(id: string, replicaId = DEFAULT_REPLICA_ID): string {
  if (!REPLICA_ID.test(replicaId)) throw new Error(`Invalid replica id: ${replicaId}`);
  return `mergeline-doc-${replicaId}-${id}`;
}

export interface YjsDocumentOptions {
  /** Separates the storage of replicas that hold the same document in one browser. */
  readonly replicaId?: string;
  readonly loadTimeoutMs?: number;
}

/**
 * Yjs-backed document persisted with `y-indexeddb`.
 *
 * `y-indexeddb` loads and compacts the stored updates, but its own update writer does not report
 * whether a write committed. This class replaces that writer: every update is added to the
 * `updates` store in a transaction whose outcome is tracked, and the document only reports
 * `saved` once every write has committed. After a failed write the next write (or
 * {@link retrySave}) stores the complete current state, so a later success really covers every
 * change and clears the error.
 */
export class YjsDocument implements CollaborativeDocument {
  readonly id: string;
  readonly replicaId: string;
  readonly ydoc: Y.Doc;
  readonly whenLoaded: Promise<void>;

  readonly #persistence: IndexeddbPersistence;
  readonly #listeners = new Set<(state: SaveState) => void>();
  #idleWaiters: (() => void)[] = [];
  #state: SaveState = 'loading';
  #loaded = false;
  #inFlight = 0;
  #failed = false;
  /** Local changes made before the stored state was loaded; written as full state afterwards. */
  #changedWhileLoading = false;
  #compactTimer: ReturnType<typeof setTimeout> | null = null;
  #destroyed = false;

  constructor(id: string, options: YjsDocumentOptions = {}) {
    this.id = id;
    this.replicaId = options.replicaId ?? DEFAULT_REPLICA_ID;
    this.ydoc = new Y.Doc();
    const persistence = new IndexeddbPersistence(
      contentDatabaseName(id, this.replicaId),
      this.ydoc,
    );
    this.#persistence = persistence;
    // Take over writing updates so their outcome can be tracked.
    this.ydoc.off('update', persistence._storeUpdate);
    this.ydoc.on('update', this.#onUpdate);
    this.whenLoaded = this.#load(options.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS);
    // Failures are reported through whenLoaded to whoever awaits it.
    this.whenLoaded.catch(() => undefined);
  }

  get saveState(): SaveState {
    return this.#state;
  }

  onSaveStateChange(listener: (state: SaveState) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async flush(): Promise<void> {
    await this.whenLoaded;
    if (this.#inFlight > 0) {
      await new Promise<void>((resolve) => this.#idleWaiters.push(resolve));
    }
    if (this.#failed) throw new Error('Some changes could not be saved on this device');
  }

  retrySave(): void {
    if (!this.#loaded || this.#destroyed || !this.#failed) return;
    this.#write(Y.encodeStateAsUpdate(this.ydoc), true);
  }

  editorBinding(): AnyExtension[] {
    return [Collaboration.configure({ document: this.ydoc, field: CONTENT_FIELD })];
  }

  toPlainText(): string {
    return contentToPlainText(this.ydoc);
  }

  async destroy(): Promise<void> {
    if (this.#destroyed) return;
    try {
      await this.flush();
    } catch {
      // Already reported through the save state.
    }
    this.#destroyed = true;
    if (this.#compactTimer) clearTimeout(this.#compactTimer);
    this.ydoc.off('update', this.#onUpdate);
    const closing = this.#persistence.destroy().catch(() => undefined);
    // A database that never opened would keep the close pending forever.
    if (this.#loaded) await closing;
    this.ydoc.destroy();
    this.#listeners.clear();
  }

  async #load(timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('Timed out reading the document from this device')),
        timeoutMs,
      );
    });
    try {
      // `_db` rejects when the database cannot be opened; `whenSynced` would wait forever.
      await Promise.race([this.#persistence._db.then(() => this.#persistence.whenSynced), timeout]);
    } catch (error) {
      this.#setState('error');
      throw error;
    } finally {
      clearTimeout(timer);
    }
    this.#loaded = true;
    if (this.#changedWhileLoading) {
      this.#write(Y.encodeStateAsUpdate(this.ydoc), true);
    } else {
      this.#setState('saved');
    }
  }

  readonly #onUpdate = (update: Uint8Array, origin: unknown): void => {
    // Updates loaded from IndexedDB are already stored.
    if (origin === this.#persistence || this.#destroyed) return;
    if (!this.#loaded) {
      this.#changedWhileLoading = true;
      return;
    }
    // After a failure, store everything so the next success leaves nothing behind.
    if (this.#failed) this.#write(Y.encodeStateAsUpdate(this.ydoc), true);
    else this.#write(update, false);
  };

  #write(update: Uint8Array, fullState: boolean): void {
    this.#inFlight += 1;
    this.#setState('saving');
    let done: Promise<void>;
    try {
      const db = this.#persistence.db;
      if (!db) throw new Error('Document storage is closed');
      const tx = db.transaction([UPDATES_STORE], 'readwrite');
      done = transactionDone(tx);
      try {
        tx.objectStore(UPDATES_STORE).add(update);
      } catch {
        // The abort rejects `done` with the transaction's error.
        tx.abort();
      }
    } catch (error) {
      done = Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    done.then(
      () => this.#settle(true, fullState),
      () => this.#settle(false, fullState),
    );
  }

  #settle(ok: boolean, fullState: boolean): void {
    this.#inFlight -= 1;
    if (!ok) this.#failed = true;
    else if (fullState) this.#failed = false;
    if (ok) this.#scheduleCompaction();

    if (this.#failed) this.#setState('error');
    else if (this.#inFlight === 0) this.#setState('saved');

    if (this.#inFlight === 0) {
      const waiters = this.#idleWaiters;
      this.#idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  /** Mirrors the merge-on-growth behaviour of the replaced `y-indexeddb` writer. */
  #scheduleCompaction(): void {
    const persistence = this.#persistence;
    if (++persistence._dbsize < PREFERRED_TRIM_SIZE || this.#compactTimer) return;
    this.#compactTimer = setTimeout(() => {
      this.#compactTimer = null;
      if (!this.#destroyed) void storeState(persistence, false).catch(() => undefined);
    }, COMPACT_DELAY_MS);
  }

  #setState(state: SaveState): void {
    if (this.#state === state) return;
    this.#state = state;
    for (const listener of this.#listeners) listener(state);
  }
}

/** Plain-text rendering of a document's content, one line per block. */
export function contentToPlainText(doc: Y.Doc): string {
  return blocksToPlainText(doc.getXmlFragment(CONTENT_FIELD));
}

/** Inline nodes stored as XML elements inside a text block. */
const INLINE_TEXT: Record<string, string> = { hardBreak: '\n' };

function isInline(node: unknown): boolean {
  return (
    node instanceof Y.XmlText || (node instanceof Y.XmlElement && node.nodeName in INLINE_TEXT)
  );
}

function blocksToPlainText(parent: Y.XmlFragment | Y.XmlElement): string {
  const lines: string[] = [];
  for (const child of parent.toArray()) {
    if (child instanceof Y.XmlText) {
      lines.push(xmlTextToPlain(child));
    } else if (child instanceof Y.XmlElement) {
      const children = child.toArray();
      lines.push(children.every(isInline) ? inlineToPlain(children) : blocksToPlainText(child));
    }
  }
  return lines.join('\n');
}

function inlineToPlain(children: readonly unknown[]): string {
  return children
    .map((c) =>
      c instanceof Y.XmlText
        ? xmlTextToPlain(c)
        : c instanceof Y.XmlElement
          ? (INLINE_TEXT[c.nodeName] ?? '')
          : '',
    )
    .join('');
}

function xmlTextToPlain(text: Y.XmlText): string {
  return (text.toDelta() as { insert?: unknown }[])
    .map((op) => (typeof op.insert === 'string' ? op.insert : ''))
    .join('');
}

/** Creates a {@link DocumentEngine} backed by Yjs and `y-indexeddb` for one replica. */
export function createYjsEngine(options: YjsDocumentOptions = {}): DocumentEngine {
  const replicaId = options.replicaId ?? DEFAULT_REPLICA_ID;
  contentDatabaseName('check', replicaId);
  return {
    open: (id) => new YjsDocument(id, { ...options, replicaId }),
    remove: async (id) => {
      await clearDocument(contentDatabaseName(id, replicaId));
    },
  };
}

/** Engine for the app's own replica. */
export const yjsEngine: DocumentEngine = createYjsEngine();
